const express = require('express');
const axios = require('axios');
const http = require('http');
const dayjs = require('dayjs');
const customParse = require('dayjs/plugin/customParseFormat');
const isSameOrAfter = require('dayjs/plugin/isSameOrAfter');

dayjs.extend(customParse);
dayjs.extend(isSameOrAfter);

const app = express();
app.use(express.json());

const DEFAULT_LIMIT = 20;

function parsePortugueseRelativeDate(text) {
  if (!text) return null;
  const t = text.trim().toLowerCase();
  try {
    if (t.includes('hoje')) return dayjs().startOf('day');
    if (t.includes('ontem')) return dayjs().subtract(1, 'day').startOf('day');

    const mDays = t.match(/(\d+)\s*dias?/);
    if (mDays) return dayjs().subtract(parseInt(mDays[1], 10), 'day').startOf('day');

    const mHours = t.match(/(\d+)\s*hora/);
    if (mHours) return dayjs().subtract(parseInt(mHours[1], 10), 'hour');

    const mDate = t.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})/);
    if (mDate) {
      const parsed = dayjs(mDate[1], ['DD/MM/YYYY', 'D/M/YYYY', 'DD/MM/YY', 'D/M/YY'], true);
      return parsed.isValid() ? parsed.startOf('day') : null;
    }

    const MONTHS = { 'jan':0,'fev':1,'mar':2,'abr':3,'mai':4,'jun':5,'jul':6,'ago':7,'set':8,'out':9,'nov':10,'dez':11 };
    const mPt = t.match(/(\d{1,2})\s*de\s*(\w+)/);
    if (mPt) {
      const monthIdx = MONTHS[mPt[2].substring(0,3)];
      if (monthIdx !== undefined) {
        const d = parseInt(mPt[1], 10);
        const now = dayjs();
        const year = monthIdx > now.month() ? now.year() - 1 : now.year();
        const parsed = dayjs(new Date(year, monthIdx, d));
        return parsed.isValid() ? parsed.startOf('day') : null;
      }
    }
  } catch (e) {
    console.log(`[WARN] Erro ao parsear data: ${text}`);
  }
  return null;
}

async function fetchViaFirecrawl(url) {
  const apiKey = process.env.FIRECRAWL_API_KEY;
  if (!apiKey) throw new Error('FIRECRAWL_API_KEY não configurada');

  const endpoint = 'https://api.firecrawl.dev/v2/scrape';
  console.log(`[FETCH] ${endpoint} -> ${url}`);
  const resp = await axios.post(
    endpoint,
    { url, formats: ['markdown'] },
    {
      timeout: 120000,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    }
  );

  const data = resp.data;
  if (!data || data.success === false) {
    const msg = data && (data.error || data.message) ? (data.error || data.message) : 'resposta inválida do Firecrawl';
    throw new Error(`Firecrawl: ${msg}`);
  }

  const markdown = data.data && data.data.markdown;
  if (typeof markdown !== 'string') {
    throw new Error('Firecrawl: campo markdown ausente na resposta');
  }
  return markdown;
}

function parseListingHeading(line) {
  const trimmed = line.trim();
  // Formato Jina: ## [titulo](url "titulo")
  let m = trimmed.match(/^##\s+\[([^\]]+)\]\(([^)]+?)(?:\s+"[^"]*")?\)\s*$/);
  if (m) return { title: m[1].trim(), url: m[2].trim() };
  // Formato Firecrawl: [**titulo**](url "titulo")
  m = trimmed.match(/^\[\*\*(.+?)\*\*\]\((\S+?)(?:\s+"[^"]*")?\)\s*$/);
  if (m) return { title: m[1].replace(/\\\|/g, '|').trim(), url: m[2].trim() };
  return null;
}

function parseListingsFromMarkdown(md) {
  const results = [];
  const lines = md.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const heading = parseListingHeading(lines[i]);
    if (!heading) continue;

    const { title, url } = heading;

    if (!/\d{6,}/.test(url)) continue;

    i++;

    const blockLines = [];
    let sectionEnd = false;
    while (i < lines.length) {
      const line = lines[i];
      if (parseListingHeading(line)) break;
      if (/^##\s/.test(line)) {
        sectionEnd = true;
        break;
      }
      // Separadores/marcadores entre cards (não fazem parte do anúncio)
      if (/^\s*(publicidade|\*\s*\*\s*\*)\s*$/i.test(line)) {
        i++;
        continue;
      }
      blockLines.push(line);
      i++;
    }
    i--;

    const block = blockLines.join('\n').trim();

    if (/publicidade/i.test(block)) {
      if (sectionEnd) break;
      continue;
    }

    const blines = block.split('\n').map(l => l.trim()).filter(Boolean);

    let price = null;
    const priceIdx = blines.findIndex(l => /^###\s/.test(l));
    if (priceIdx >= 0) {
      const pm = blines[priceIdx].match(/###\s*(R?\$?\s*[\d\s.,]+)/);
      if (pm) price = pm[1].trim();
    }

    let dateText = null;
    const dateIdx = blines.findIndex(l => /\b(Hoje|Ontem|\d{1,2}\s*de\s*\w+|há\s+\d+)/i.test(l));
    if (dateIdx >= 0) dateText = blines[dateIdx];

    let location = null;
    if (priceIdx >= 0) {
      const start = priceIdx + 1;
      const end = dateIdx >= 0 ? dateIdx : blines.length;
      const locLines = blines.slice(start, end).filter(l => {
        if (/^(publicidade|Chat$|!\[|Adicionar|Ir para|Patrocinado|Destaque|\*$|Slide|Histórico|Reduziu|Aceita|Avaliações|Online|Localiza)/i.test(l)) return false;
        return l.length > 2;
      });
      if (locLines.length > 0) location = locLines[locLines.length - 1];
    }

    let image = null;
    const imgMatch = block.match(/!\[[^\]]*\]\(([^)]+)\)/);
    if (imgMatch) image = imgMatch[1];

    results.push({ title, price, link: url, location, date_text: dateText, image });

    if (sectionEnd) break;
  }

  return results;
}

async function runScraper(url, maxItems, dateFrom) {
  console.log(`[1] Fetching via Firecrawl: ${url}`);
  const markdown = await fetchViaFirecrawl(url);
  const kb = (markdown.length / 1024).toFixed(1);
  console.log(`[2] Markdown recebido: ${kb}KB`);

  const rawItems = parseListingsFromMarkdown(markdown);
  console.log(`[3] Itens brutos: ${rawItems.length}`);

  const normalized = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    try {
      const parsedDate = it.date_text ? parsePortugueseRelativeDate(it.date_text) : null;

      let priceNum = null;
      if (it.price) {
        const match = it.price.match(/([\d\s.,]+)/);
        if (match) priceNum = parseFloat(match[1].replace(/\./g, '').replace(',', '.').replace(/\s/g, ''));
      }

      normalized.push({
        id: i + 1,
        title: it.title,
        price_text: it.price,
        price: priceNum,
        link: it.link,
        location: it.location,
        image: it.image,
        date_text: it.date_text,
        date_parsed: parsedDate ? parsedDate.format('YYYY-MM-DD') : null,
        scraped_at: dayjs().format('YYYY-MM-DD HH:mm:ss')
      });
    } catch (err) {
      console.error(`[ERRO] Falha ao processar item ${i}:`, err.message);
    }
  }

  let filtered = normalized;
  if (dateFrom) {
    filtered = normalized.filter(x => {
      if (!x.date_parsed) return false;
      return dayjs(x.date_parsed).isSameOrAfter(dateFrom, 'day');
    });
  }

  const seen = new Set();
  const final = [];
  for (const item of filtered) {
    if (!seen.has(item.link)) {
      seen.add(item.link);
      final.push(item);
    }
  }

  console.log(`[4] Final: ${final.length} itens`);
  return final.slice(0, maxItems);
}

// ============================================================================
// NetImóveis — mesma lógica/contrato da Azure Function (GetUpdates)
// ============================================================================

const NETIMOVEIS_ENDPOINT = 'https://www.netimoveis.com/Listagem/Buscar';
const NETIMOVEIS_SITE_BASE = 'https://www.netimoveis.com';
const NETIMOVEIS_IMAGE_CDN = 'https://img.netimoveis.com/fotos-imoveis/';
const NETIMOVEIS_TRANSACOES_VALIDAS = ['venda', 'locacao', 'lancamento'];

const NETIMOVEIS_TIPOS_POR_SLUG = {
  'apartamento': 'apartamento',
  'casa': 'casa',
  'area-privativa': 'area-privativa',
  'cobertura': 'cobertura',
  'casa-em-condominio': 'casa-em-condominio',
  'casa-de-vila': 'casa-de-vila',
  'sobrado': 'sobrado',
  'studio': 'studio',
  'kitchenette': 'kitchenette',
  'loft': 'loft',
  'village': 'village',
  'flat': 'flat',
  'ilha': 'ilha',
  'loja': 'loja',
  'sala': 'sala',
  'casa-comercial': 'casa-comercial',
  'andar-pilotis': 'andar-pilotis',
  'fazenda': 'fazenda',
  'galpao': 'galpao',
  'garagem': 'garagem',
  'hotel': 'hotel',
  'area-incorporacao': 'area-incorporacao',
  'predio': 'predio',
  'lote-area-terreno': 'lote-area-terreno',
  'duplex': 'apartamento',
  'triplex': 'apartamento',
  'casa-geminada': 'casa',
  'casa-de-condominio': 'casa-em-condominio',
  'kitnet': 'kitchenette',
  'kitinete': 'kitchenette',
  'apart-hotel': 'flat',
  'ponto-comercial': 'loja',
  'salao': 'loja',
  'conjunto-de-lojas': 'loja',
  'sobre-loja': 'loja',
  'shopping': 'loja',
  'conjunto-de-salas': 'sala',
  'consultorio': 'sala',
  'clinica': 'sala',
  'coworking': 'sala',
  'sitio': 'fazenda',
  'chacara': 'fazenda',
  'haras': 'fazenda',
  'barracao': 'galpao',
  'estacionamento': 'garagem',
  'motel': 'hotel',
  'pousada': 'hotel',
  'hotel-fazenda': 'hotel',
  'empreendimento': 'area-incorporacao',
  'clube': 'predio',
  'lote': 'lote-area-terreno',
  'terreno': 'lote-area-terreno',
  'lote-terreno': 'lote-area-terreno',
  'lote-em-condominio': 'lote-area-terreno',
};

class JsonParseError extends Error {}

function separarListaNetimoveis(valor) {
  if (!valor || !String(valor).trim()) return [];
  return String(valor)
    .split(',')
    .map(v => v.trim())
    .filter(v => v.length > 0);
}

function extrairTransacaoNetimoveis(path, transacaoQuery) {
  if (transacaoQuery && String(transacaoQuery).trim()) return String(transacaoQuery).trim();

  const primeiroSegmento = (path || '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)[0] || '';
  for (const valida of NETIMOVEIS_TRANSACOES_VALIDAS) {
    if (primeiroSegmento.toLowerCase() === valida) return valida;
  }
  return 'venda';
}

function extrairTransacaoDaUrlNetimoveis(url) {
  const uri = new URL(url);
  return extrairTransacaoNetimoveis(uri.pathname, uri.searchParams.get('transacao') || '');
}

function extrairTiposNetimoveis(path, tiposQuery) {
  const daQuery = separarListaNetimoveis(tiposQuery);
  if (daQuery.length > 0) return daQuery;

  const segmentos = (path || '').split('/').filter(Boolean);
  const ultimo = segmentos.length > 0 ? segmentos[segmentos.length - 1] : '';
  const canonico = NETIMOVEIS_TIPOS_POR_SLUG[ultimo.toLowerCase()];
  return canonico ? [canonico] : [];
}

function extrairLocalidadesNetimoveis(localizacao) {
  const resultado = [];
  if (!localizacao || !String(localizacao).trim()) return resultado;

  const valor = String(localizacao).trim();
  if (valor.startsWith('[')) {
    try {
      const parsed = JSON.parse(valor);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && typeof item.idLocalizacao === 'string' && item.idLocalizacao.trim()) {
            resultado.push(item.idLocalizacao);
          }
        }
      }
      return resultado;
    } catch (e) {
      return resultado;
    }
  }

  return separarListaNetimoveis(valor);
}

function parseValorNetimoveis(bruto) {
  if (bruto === null || bruto === undefined || !String(bruto).trim()) return 0;
  const limpo = String(bruto).replace(/[^\d.,]/g, '');
  if (!limpo.length) return 0;

  const ultimoPonto = limpo.lastIndexOf('.');
  const ultimaVirgula = limpo.lastIndexOf(',');
  let normalizado;

  if (ultimaVirgula > ultimoPonto) {
    normalizado = limpo.replace(/\./g, '').replace(',', '.');
  } else if (ultimoPonto > -1 && limpo.length - ultimoPonto - 1 !== 3) {
    normalizado = limpo.replace(/,/g, '');
  } else {
    normalizado = limpo.replace(/\./g, '').replace(',', '.');
  }

  const valor = Number.parseFloat(normalizado);
  return Number.isFinite(valor) ? valor : 0;
}

function formatarDecimalNetimoveis(valor) {
  if (!Number.isFinite(valor)) return '0';
  const arredondado = Math.round((valor + Number.EPSILON) * 100) / 100;
  return String(arredondado);
}

function buildNetimoveisRequestBody(url) {
  const uri = new URL(url);
  const query = uri.searchParams;

  const get = (...names) => {
    for (const name of names) {
      const value = query.get(name);
      if (value && value.trim()) return value.trim();
    }
    return null;
  };

  const getInt = (...names) => {
    const raw = get(...names);
    if (raw === null) return null;
    const digits = raw.replace(/\D/g, '');
    const n = Number.parseInt(digits, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const getDouble = (...names) => {
    const raw = get(...names);
    return raw === null ? null : parseValorNetimoveis(raw);
  };

  const filtros = {};
  filtros.transacao = extrairTransacaoNetimoveis(uri.pathname, get('transacao'));
  filtros.pagina = getInt('pag', 'pagina') ?? 1;
  filtros.registrosPorPagina = 21;
  filtros.order = get('ordem', 'order') ?? 'mais-recente';
  filtros.formato = 'lista';
  filtros.modoBusca = 'api';
  filtros.timestampBusca = new Date().toISOString();
  filtros.urlLocalidade = extrairLocalidadesNetimoveis(get('localizacao'));
  filtros.tipos = extrairTiposNetimoveis(uri.pathname, get('tipo', 'tipos'));
  filtros.caracteristicas = separarListaNetimoveis(get('maisOpcoes'));

  const adicionar = (chave, valor) => {
    if (valor !== null && valor !== undefined) filtros[chave] = valor;
  };

  adicionar('quartos', getInt('quartos'));
  adicionar('banhos', getInt('banhos'));
  adicionar('vagasGaragem', getInt('vagas'));
  adicionar('valorImovelMin', getDouble('precoMin', 'valorMin', 'valorMinimo'));
  adicionar('valorImovelMax', getDouble('precoMax', 'valorMax', 'valorMaximo'));
  adicionar('areaMinima', getDouble('areaMin', 'areaMinima'));
  adicionar('areaMaxima', getDouble('areaMax', 'areaMaxima'));

  filtros.coordenadas = [];
  filtros.imovel = [];

  return filtros;
}

async function fetchNetimoveisViaFirecrawl(requestBody, urlOriginal) {
  const apiKey = process.env.FIRECRAWL_API_KEY_NETIMOVEIS;
  if (!apiKey) throw new Error('FIRECRAWL_API_KEY_NETIMOVEIS não configurada');

  const payloadJson = JSON.stringify(requestBody);
  const actionScript = `(() => {
  var xhr = new XMLHttpRequest();
  xhr.open('POST', ${JSON.stringify(NETIMOVEIS_ENDPOINT)}, false);
  xhr.setRequestHeader('Content-Type', 'application/json');
  xhr.setRequestHeader('X-Listagem-Fetch-Source', 'api');
  xhr.send(${JSON.stringify(payloadJson)});
  return JSON.stringify({ status: xhr.status, body: xhr.responseText });
})()`;

  const endpoint = 'https://api.firecrawl.dev/v2/scrape';
  console.log(`[FETCH] ${endpoint} -> ${NETIMOVEIS_ENDPOINT} (${urlOriginal})`);
  const resp = await axios.post(
    endpoint,
    {
      url: `${NETIMOVEIS_SITE_BASE}/`,
      formats: ['markdown'],
      timeout: 120000,
      actions: [
        { type: 'wait', milliseconds: 1500 },
        { type: 'executeJavascript', script: actionScript }
      ]
    },
    {
      timeout: 180000,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    }
  );

  const data = resp.data;
  if (!data || data.success === false) {
    const msg = data && (data.error || data.message) ? (data.error || data.message) : 'resposta inválida do Firecrawl';
    throw new Error(`Firecrawl: ${msg}`);
  }

  const returns = data.data && data.data.actions && Array.isArray(data.data.actions.javascriptReturns)
    ? data.data.actions.javascriptReturns
    : null;
  const first = returns && returns[0] ? returns[0].value : null;
  if (first === null || first === undefined) {
    throw new Error('Firecrawl: retorno do executeJavascript ausente');
  }

  let parsed;
  if (typeof first === 'string') {
    try {
      parsed = JSON.parse(first);
    } catch (e) {
      throw new JsonParseError(e.message);
    }
  } else {
    parsed = first;
  }

  const status = Number(parsed && parsed.status);
  if (status !== 422 && !(status >= 200 && status < 300)) {
    const reason = http.STATUS_CODES[status] || '';
    throw new Error(`Erro ao buscar imóveis: ${status}${reason ? ` ${reason}` : ''}`);
  }

  const corpo = parsed && parsed.body;
  let json;
  try {
    json = typeof corpo === 'string' ? JSON.parse(corpo) : corpo;
  } catch (e) {
    throw new JsonParseError(e.message);
  }

  if (json && json.erro === true) {
    const msg = json.mensagem;
    const mensagem = msg === null || msg === undefined ? null : String(msg);
    const detalhe = !mensagem || !mensagem.trim() ? 'API NetImóveis retornou erro' : mensagem;
    throw new Error(`Erro ao buscar imóveis: ${detalhe}`);
  }

  return json;
}

function lerTextoNetimoveis(elemento, propriedade) {
  if (!elemento || typeof elemento !== 'object' || Array.isArray(elemento)) return '';
  if (!Object.prototype.hasOwnProperty.call(elemento, propriedade)) return '';
  const valor = elemento[propriedade];
  if (typeof valor === 'string') return valor;
  if (typeof valor === 'number') return String(valor);
  return '';
}

function primeiraFotoNetimoveis(imovel) {
  if (!imovel || !Array.isArray(imovel.fotos)) return null;
  for (const foto of imovel.fotos) {
    const caminho = lerTextoNetimoveis(foto, 'foto');
    if (caminho && caminho.trim()) return caminho;
  }
  return null;
}

function juntarNetimoveis(...partes) {
  return partes.filter(p => p && String(p).trim()).join(', ');
}

async function getLatestNetimoveisProducts(url) {
  const corpo = buildNetimoveisRequestBody(url);
  const json = await fetchNetimoveisViaFirecrawl(corpo, url);

  const imoveis = json && json.imovelCampos;
  if (!Array.isArray(imoveis)) return [];

  const transacao = extrairTransacaoDaUrlNetimoveis(url);
  const idsAdicionados = new Set();
  const lista = [];

  for (const imovel of imoveis) {
    const id = lerTextoNetimoveis(imovel, 'imovel_id');
    if (!id || !id.trim() || idsAdicionados.has(id)) continue;
    idsAdicionados.add(id);

    const bairro = lerTextoNetimoveis(imovel, 'bairro');
    const cidade = lerTextoNetimoveis(imovel, 'cidade');
    const logradouro = lerTextoNetimoveis(imovel, 'logradouro');
    const link = lerTextoNetimoveis(imovel, 'link');
    const foto = primeiraFotoNetimoveis(imovel);
    const titulo = lerTextoNetimoveis(imovel, 'titulo');
    const tituloLink = lerTextoNetimoveis(imovel, 'tituloLink');

    lista.push({
      id,
      contractType: transacao,
      title: !titulo || !titulo.trim() ? tituloLink : titulo,
      price: formatarDecimalNetimoveis(parseValorNetimoveis(lerTextoNetimoveis(imovel, 'valorImovel'))),
      condominium: formatarDecimalNetimoveis(parseValorNetimoveis(lerTextoNetimoveis(imovel, 'valorCondominio'))),
      location: juntarNetimoveis(bairro, cidade),
      address: juntarNetimoveis(logradouro, bairro, cidade),
      link: !link || !link.trim() ? null : (/^http/i.test(link) ? link : NETIMOVEIS_SITE_BASE + link),
      image: !foto || !foto.trim() ? null : NETIMOVEIS_IMAGE_CDN + foto,
      date: new Date().toISOString()
    });
  }

  return lista;
}

app.post(['/get-updates', '/api/get-updates'], async (req, res) => {
  req.setTimeout(240000);
  console.log('\n--- POST /api/get-updates ---');

  try {
    const requestBody = req.body;

    if (!requestBody || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
      return res.status(400).json({
        error: 'JSON inválido (corpo da requisição ou resposta da NetImóveis).',
        details: 'O corpo da requisição deve ser um objeto JSON.'
      });
    }

    if (requestBody.url !== undefined && requestBody.url !== null && typeof requestBody.url !== 'string') {
      return res.status(400).json({
        error: 'JSON inválido (corpo da requisição ou resposta da NetImóveis).',
        details: 'A propriedade "url" deve ser uma string.'
      });
    }

    if (typeof requestBody.url !== 'string' || !requestBody.url.trim()) {
      console.log('[WARN] Corpo da requisição inválido ou URL não fornecida.');
      return res.status(400).type('text/plain').send("Erro: O corpo da requisição deve ser um JSON contendo uma propriedade 'url'.");
    }

    const urlToSearch = requestBody.url;
    const produtos = await getLatestNetimoveisProducts(urlToSearch);
    console.log(`[NETIMOVEIS] Encontrados ${produtos.length} imóveis`);

    return res.status(200).json({
      message: `Encontrados ${produtos.length} imóveis na busca (página 1, ordenados por mais recente).`,
      count: produtos.length,
      updatedAt: new Date().toISOString(),
      data: produtos
    });
  } catch (err) {
    if (err instanceof JsonParseError) {
      console.error('[ERRO JSON]', err.message);
      return res.status(400).json({
        error: 'JSON inválido (corpo da requisição ou resposta da NetImóveis).',
        details: err.message
      });
    }
    console.error('[ERRO API get-updates]', err);
    return res.status(500).json({
      error: 'Ocorreu um erro interno ao processar a solicitação.',
      details: err && err.message ? err.message : String(err)
    });
  }
});

app.get('/scrape', async (req, res) => {
  req.setTimeout(180000);
  console.log(`\n--- /scrape ---`);

  const { url, date_from, limit } = req.query;
  if (!url) return res.status(400).json({ error: 'URL obrigatória' });

  const maxItems = parseInt(limit || DEFAULT_LIMIT);
  let dateFromObj = null;
  if (date_from) {
    dateFromObj = dayjs(date_from, ['YYYY-MM-DD', 'DD/MM/YYYY'], true);
  }

  try {
    const items = await runScraper(url, maxItems, dateFromObj);
    res.json({ success: true, count: items.length, items });
  } catch (err) {
    console.error('[ERRO API]', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({
      error: 'JSON inválido (corpo da requisição ou resposta da NetImóveis).',
      details: err.message
    });
  }
  return next(err);
});

app.get('/', (req, res) => res.json({ status: 'API Online (Firecrawl)' }));
app.get('/health', (req, res) => res.json({ status: 'ok' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`API rodando na porta ${PORT} (via Firecrawl)`);
});
