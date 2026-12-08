'use strict';
/* Proxy de rede do ASC DESK (roda no processo principal).
   A interface pede app://asc/__p?u=<endereco> e este modulo busca o conteudo direto:
   streaming, Range, redirecionamentos, sem CORS. Travas: so http/https, so GET, nunca o proprio
   computador nem a rede local. A checagem de IP acontece NA CONEXAO (lookup), o que impede DNS rebinding. */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { Readable: NodeReadable } = require('stream');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 }),
};

/* Imagens (capas/logos) ficam num grupo à parte e pequeno: nunca tomam as conexões do vídeo */
const imgAgents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 4, maxTotalSockets: 8, keepAliveMsecs: 15000 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 4, maxTotalSockets: 8, keepAliveMsecs: 15000 }),
};

function v4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}
function isPrivateIp(ip) {
  if (!ip) return true;
  ip = String(ip).toLowerCase();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+|[\da-f]{1,4}:[\da-f]{1,4})$/);
  if (mapped) {
    if (mapped[1].includes('.')) return v4Private(mapped[1]);
    const [high, low] = mapped[1].split(':').map((part) => parseInt(part, 16));
    return v4Private(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (net.isIPv4(ip)) return v4Private(ip);
  if (net.isIPv6(ip)) {
    const halves = ip.split('::');
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const parts = halves.length === 2
      ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
      : left;
    if (parts.length === 8 && parts.slice(0, 5).every((part) => parseInt(part, 16) === 0) && parseInt(parts[5], 16) === 0xffff) {
      const high = parseInt(parts[6], 16), low = parseInt(parts[7], 16);
      return v4Private(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || /^ff/.test(ip);
  }
  return true;
}

/* Cache curto de DNS: cada canal/trecho novo não precisa perguntar o endereço de novo (ajuda PC e internet lentos).
   O filtro de endereços locais/privados continua sendo aplicado a CADA conexão, mesmo com cache. */
const dnsCache = new Map();
const DNS_TTL = 10 * 60 * 1000;   /* vale por 10 minutos */
const DNS_STALE = 60 * 60 * 1000; /* vencido ate 1 hora: usa o antigo na hora e renova por tras (nunca deixa o video esperando o DNS) */
const dnsWait = new Map();
function dnsFresh(host, cb) {
  let w = dnsWait.get(host);
  if (!w) {
    w = [];
    dnsWait.set(host, w);
    dns.lookup(host, { all: true, verbatim: true }, (err, list) => {
      dnsWait.delete(host);
      if (!err && list && list.length) {
        if (dnsCache.size > 500) dnsCache.delete(dnsCache.keys().next().value);
        dnsCache.set(host, { list, exp: Date.now() + DNS_TTL });
      }
      for (const f of w) f(err, list);
    });
  }
  w.push(cb);
}
function resolveAll(host, cb) {
  const c = dnsCache.get(host);
  if (c) {
    if (c.exp > Date.now()) return cb(null, c.list);
    if (Date.now() - c.exp < DNS_STALE) { dnsFresh(host, () => {}); return cb(null, c.list); }
  }
  dnsFresh(host, cb);
}

function makeLookup(allowPrivate) {
  return (host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    resolveAll(host, (err, list) => {
      if (err) return cb(err);
      const ok = (list || []).filter((a) => allowPrivate || !isPrivateIp(a.address));
      if (!ok.length) {
        const e = new Error('blocked'); e.code = 'EBLOCKED'; return cb(e);
      }
      ok.sort((x, y) => x.family - y.family); /* IPv4 primeiro: evita esperar um IPv6 que nao responde */
      if (opts && opts.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}

/* O Electron manda um nome proprio ("Electron" / "asc-desk"). Muitos servidores IPTV e protecoes (Cloudflare) recusam esse nome.
   Por isso, se vier nome de Electron/do app, usamos o de um Chrome comum. */
function cleanUA(ua) {
  if (!ua || /electron|asc-desk|ascdesk/i.test(ua)) return UA;
  return ua;
}

/* Cabeçalhos pedidos pela lista para um canal (User-Agent, Referer, Origin, Cookie). A interface manda um JSON curto em ?h=.
   Só estes quatro são aceitos; quebras de linha e tamanho são cortados aqui, mesmo que a interface já tenha limpado. */
const EXTRA = { ua: 'User-Agent', rf: 'Referer', og: 'Origin', ck: 'Cookie' };
function parseExtra(raw) {
  if (!raw || typeof raw !== 'string' || raw.length > 4096) return null;
  let o;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  const r = {};
  for (const k of Object.keys(EXTRA)) {
    if (typeof o[k] !== 'string') continue;
    const v = o[k].replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 512);
    if (v) r[k] = v;
  }
  return Object.keys(r).length ? r : null;
}

function pick(h, name) {
  if (!h) return undefined;
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) return h[k];
  return undefined;
}

/* Abre o endereco seguindo redirecionamentos (ate 6). Devolve {status, message, headers, finalUrl, body} ou {error:<http>} */
/* Canais 24 h e adultos rodam numa fila de arquivos em loop. Muitos servidores so montam a fila quando chega o 1o pedido e
   demoram a responder: para esses (opt.slow) o app espera um pouco mais (20 s) e repete uma vez, sem ficar parado. */
const SLOW_TIMEOUT = 20000;
async function openOne(target, inHeaders, opt = {}) {
  const allowPrivate = !!opt.allowPrivate;
  const timeout = opt.timeout || (opt.slow ? SLOW_TIMEOUT : 15000);
  const lookup = makeLookup(allowPrivate);
  let url;
  try { url = new URL(target); } catch { return { error: 400 }; }
  let retried = false;
  const extra = opt.extra || null, firstHost = url.host;
  for (let i = 0; i < 7; i++) {
    if (opt.signal && opt.signal.aborted) return { error: 499 };
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 400 };
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!host) return { error: 400 };
    if (net.isIP(host) && !allowPrivate && isPrivateIp(host)) return { error: 403 };
    const headers = {
      'User-Agent': extra && extra.ua ? extra.ua : cleanUA(pick(inHeaders, 'user-agent')),
      'Accept': pick(inHeaders, 'accept') || '*/*',
      'Accept-Encoding': 'identity',
    };
    if (extra) {
      if (extra.rf) headers.Referer = extra.rf;
      if (extra.og) headers.Origin = extra.og;
      if (extra.ck && url.host === firstHost) headers.Cookie = extra.ck; /* cookie nunca segue um redirecionamento para outro servidor */
    }
    const rg = pick(inHeaders, 'range');
    if (rg) headers.Range = rg;
    const lib = url.protocol === 'https:' ? https : http;
    let res;
    try {
      res = await new Promise((resolve, reject) => {
        const req = lib.request(url, { method: 'GET', headers, lookup, agent: (opt.image ? imgAgents : agents)[url.protocol] }, (r) => { req.removeAllListeners('timeout'); resolve(r); });
        req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        req.on('error', reject);
        if (opt.signal) opt.signal.addEventListener('abort', () => req.destroy(Object.assign(new Error('abort'), { code: 'EABORT' })), { once: true });
        req.end();
      });
    } catch (e) {
      const code = (e && e.code) || 'ERR';
      if (code === 'EABORT' || (opt.signal && opt.signal.aborted)) return { error: 499, code };
      /* conexao reaproveitada que o servidor ja tinha fechado: tenta de novo uma vez, com conexao nova */
      if (!retried && (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED')) { retried = true; i--; continue; }
      return { error: code === 'EBLOCKED' ? 403 : code === 'ETIMEDOUT' ? 504 : 502, code };
    }
    const sc = res.statusCode;
    if (sc >= 300 && sc < 400 && sc !== 304 && res.headers.location) {
      res.resume();
      try { url = new URL(res.headers.location, url); } catch { return { error: 502 }; }
      continue;
    }
    if (opt.signal && opt.signal.aborted) { res.destroy(); return { error: 499, code: 'EABORT' }; } /* cancelado enquanto a resposta chegava: fecha a conexao agora */
    /* so derruba se o servidor parou de enviar; se foi o app que pausou a leitura (buffer cheio), nao */
    res.setTimeout(45000, () => { if (res.isPaused() || res.readableLength > 0) return; res.destroy(); });
    if (opt.signal) opt.signal.addEventListener('abort', () => res.destroy(), { once: true }); /* fecha o canal antigo na hora (servidores com 1 conexao por login) */
    return { status: sc, message: res.statusMessage || '', headers: res.headers, finalUrl: url.toString(), body: res, ip: (res.socket && res.socket.remoteAddress) || '' };
  }
  return { error: 508 };
}


/* ---------- Servidor que recusa o app (HTTP 401/403) ----------
   Muitos servidores IPTV so aceitam certos players (VLC, IPTV Smarters, okhttp...) e devolvem 403 para qualquer outro nome.
   Quando isso acontece, o proxy tenta sozinho as outras identificacoes, na hora, e LEMBRA qual funcionou para aquele servidor.
   Nao mexe em imagens nem em pedidos que ja trazem User-Agent proprio da lista. Se nenhuma funcionar, espera 60 s antes de tentar tudo de novo. */
const UA_ALT = [
  null,
  'VLC/3.0.21 LibVLC/3.0.21',
  'IPTVSmartersPro',
  'okhttp/4.12.0',
  'Lavf/60.16.100',
  'Kodi/20.2 (Windows NT 10.0; Win64; x64) App_Bitness/64 Version/20.2-Git:20231210-a8e0f4b3e2',
  'Dalvik/2.1.0 (Linux; U; Android 11; SM-G991B Build/RP1A.200720.012)',
  'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/80.0.3987.162 Mobile Safari/537.36',
  'ExoPlayerLib/2.19.1',
  'Tivimate/4.7.0',
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager',
];
/* Identificacoes que o plano B (Chromium) tambem tenta: apps de celular/TV costumam ser liberados onde o navegador e barrado */
const CHROME_ALT = [null, 'okhttp/4.12.0', 'VLC/3.0.21 LibVLC/3.0.21', 'ExoPlayerLib/2.19.1', 'Dalvik/2.1.0 (Linux; U; Android 11; SM-G991B Build/RP1A.200720.012)', 'IPTVSmartersPro'];
const uaMemo = new Map(); /* servidor -> indice em UA_ALT que funcionou */
const uaFail = new Map(); /* servidor -> quando todas falharam */
const UA_COOLDOWN = 60 * 1000;
/* Diario das tentativas deste pedido (para a tela "Informacoes do canal" mostrar o que aconteceu com cada identificacao) */
const T = (opt, how, ua, r) => { if (opt && opt.trace && opt.trace.length < 30) opt.trace.push(how + ':' + String(ua || 'padrao').slice(0, 12) + '=' + (r ? (r.error ? 'erro' + r.error + (r.code ? '/' + r.code : '') : r.status) : 'falhou')); };
const refused = (r) => !r.error && (r.status === 401 || r.status === 403);
function drop(r) { try { if (r && r.body) r.body.destroy(); } catch { /* ja fechou */ } }
/* ---------- Plano B: rede do Chromium ----------
   Alguns servidores (Cloudflare e parecidos) recusam o Node pela "impressao digital" da conexao (TLS/cabecalhos), nao pelo nome do app.
   Nesses casos, depois de tentar as identificacoes acima, o pedido e refeito pela rede do proprio Chromium (a mesma de um navegador).
   O main.js entrega a funcao (setBrowserFetch). A trava de enderecos locais continua valendo: o endereco e conferido antes e a cada redirecionamento. */
let browserFetch = null;
function setBrowserFetch(fn) { browserFetch = typeof fn === 'function' ? fn : null; }
const chromeHosts = new Map(); /* servidores que so respondem pelo Chromium: servidor -> identificacao que funcionou (null = a padrao) */
async function hostIsPublic(host) {
  host = String(host || '').replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (net.isIP(host)) return !isPrivateIp(host);
  const list = await new Promise((res) => resolveAll(host, (e, l) => res(e ? [] : l)));
  return list.length > 0 && list.every((a) => !isPrivateIp(a.address));
}
/* Tenta o Chromium com cada identificacao de CHROME_ALT. Devolve {r, ua} na primeira que nao for recusada, ou {r} com a ultima recusa. */
async function viaBrowserAny(target, inHeaders, opt, only) {
  let last = null;
  const list = only !== undefined ? [only] : CHROME_ALT;
  for (const ua of list) {
    if (opt.signal && opt.signal.aborted) break;
    const o = ua ? Object.assign({}, opt, { extra: Object.assign({}, opt.extra || {}, { ua }) }) : opt;
    const b = await viaBrowser(target, inHeaders, o);
    T(opt, 'chromium', ua, b);
    if (!b) { if (!browserFetch) break; continue; }
    if (!refused(b)) { if (last) drop(last); return { r: b, ua }; }
    if (last) drop(last);
    last = b;
  }
  return { r: last, ua: null };
}
async function viaBrowser(target, inHeaders, opt) {
  if (!browserFetch) return null;
  try {
    let u; try { u = new URL(target); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!opt.allowPrivate && !(await hostIsPublic(u.hostname))) return null;
    const extra = opt.extra || null;
    const headers = { 'Accept': pick(inHeaders, 'accept') || '*/*' };
    const rg = pick(inHeaders, 'range'); if (rg) headers.Range = rg;
    if (extra) { if (extra.ua) headers['User-Agent'] = extra.ua; if (extra.rf) headers.Referer = extra.rf; if (extra.og) headers.Origin = extra.og; if (extra.ck) headers.Cookie = extra.ck; }
    const guard = async (to) => { if (opt.allowPrivate) return true; try { const t = new URL(to); return (t.protocol === 'http:' || t.protocol === 'https:') && await hostIsPublic(t.hostname); } catch { return false; } };
    return await browserFetch(target, headers, { signal: opt.signal, timeout: opt.timeout || (opt.slow ? SLOW_TIMEOUT : 15000), guard });
  } catch { return null; }
}

/* ---------- Por que a Cloudflare recusou? ----------
   Quando a resposta 401/403 vem da Cloudflare, le o comeco da pagina de bloqueio (e o cabecalho cf-mitigated) e guarda em r.cf:
   'challenge' (verificacao de navegador), um codigo de erro da Cloudflare (1003, 1005, 1006, 1009, 1010, 1020...) ou 'block' (nao deu para saber).
   O corpo lido e devolvido ao leitor, entao nada se perde. So roda em resposta recusada pela Cloudflare. */
async function tagBlock(r) {
  if (!r || r.error || r.cf !== undefined) return r;
  const h = r.headers || {};
  let head = '';
  try {
    const got = await readAll(r.body, 8192, null, 3000);
    const chunks = got.big ? got.chunks : [got.buf];
    head = Buffer.concat(chunks).toString('utf8', 0, 8192);
    if (got.big) { try { r.body.destroy(); } catch { /* ja fechou */ } }
    r.body = NodeReadable.from(chunks);
  } catch { /* sem corpo: fica so com os cabecalhos */ }
  r.head = head; /* comeco da resposta (ate 8 KB), so para diagnostico */
  if (!(h['cf-ray'] || /cloudflare/i.test(String(h.server || '')))) { r.cf = ''; return r; }
  const m = /error code:?\s*(\d{4})/i.exec(head) || /cf-error-code[^>]*>\s*(\d{4})/i.exec(head) || /\bError\s+(1\d{3})\b/.exec(head);
  if (String(h['cf-mitigated'] || '').toLowerCase() === 'challenge' || /just a moment|cf-chl|challenge-platform|cf_chl_opt/i.test(head)) r.cf = 'challenge';
  else if (m) r.cf = m[1];
  else r.cf = 'block';
  return r;
}

async function open(target, inHeaders, opt = {}) {
  opt = Object.assign({}, opt, { trace: [] });
  const r = await openCore(target, inHeaders, opt);
  if (!refused(r)) return r;
  r.trace = opt.trace;
  return tagBlock(r);
}

async function openCore(target, inHeaders, opt = {}) {
  if (opt.image) return openOne(target, inHeaders, opt);
  if (opt.extra && opt.extra.ua) { /* a lista pediu um User-Agent: usa o dela; se o servidor recusar, ainda tenta pela rede do Chromium com o mesmo nome */
    const first = await openOne(target, inHeaders, opt);
    T(opt, 'node', opt.extra.ua, first);
    if (!refused(first)) return first;
    const b = await viaBrowser(target, inHeaders, opt);
    T(opt, 'chromium', opt.extra.ua, b);
    if (b && !refused(b)) { drop(first); return b; }
    if (b) drop(b);
    return first;
  }
  let host = '';
  try { host = new URL(target).host; } catch { return openOne(target, inHeaders, opt); }
  if (chromeHosts.has(host)) {
    const known = await viaBrowserAny(target, inHeaders, opt, chromeHosts.get(host));
    if (known.r && !refused(known.r)) return known.r;
    if (known.r) drop(known.r);
    chromeHosts.delete(host);
  }
  const withUA = (i) => (i ? Object.assign({}, opt, { extra: Object.assign({}, opt.extra || {}, { ua: UA_ALT[i] }) }) : opt);
  const first = uaMemo.get(host) || 0;
  let r = await openOne(target, inHeaders, withUA(first));
  T(opt, 'node', UA_ALT[first] || (opt.extra && opt.extra.ua), r);
  if (!refused(r)) return r;
  const fl = uaFail.get(host);
  if (fl && fl.b === !!browserFetch && Date.now() - fl.t < UA_COOLDOWN) return r;
  for (let i = 0; i < UA_ALT.length; i++) {
    if (i === first) continue;
    if (opt.signal && opt.signal.aborted) return r;
    drop(r);
    r = await openOne(target, inHeaders, withUA(i));
    T(opt, 'node', UA_ALT[i] || (opt.extra && opt.extra.ua), r);
    if (!refused(r)) { uaMemo.set(host, i); uaFail.delete(host); return r; }
  }
  /* nenhuma identificacao serviu: tenta pela rede do Chromium */
  const any = await viaBrowserAny(target, inHeaders, opt);
  const b = any.r;
  if (b && !refused(b)) {
    drop(r);
    if (chromeHosts.size > 300) chromeHosts.delete(chromeHosts.keys().next().value);
    chromeHosts.set(host, any.ua); uaFail.delete(host);
    return b;
  }
  if (b) drop(b);
  if (uaMemo.size > 300) uaMemo.delete(uaMemo.keys().next().value);
  if (uaFail.size > 300) uaFail.delete(uaFail.keys().next().value);
  uaFail.set(host, { t: Date.now(), b: !!browserFetch });
  return r;
}

const NOBODY = new Set([101, 204, 205, 304]);
const VOD_AHEAD = 12 * 1024 * 1024; /* filmes e series: le ate 12 MB na frente */
/* Ao vivo (sem tamanho conhecido): guarda até 16 MB na frente (~30 s de vídeo). Se a tela do PC demorar para ler
   (PC fraco ocupado), o servidor continua sendo atendido: servidores IPTV cortam ou pulam dados de quem lê devagar,
   e dado pulado no meio do vídeo vira erro de decodificação. */
const LIVE_AHEAD = 16 * 1024 * 1024;
/* Converte o resultado de open() em Response (API web) para o protocolo do Electron */
function toResponse(r, Readable) {
  const H = {};
  if (r.error) {
    /* X-Err: motivo tecnico da falha (ex.: ECONNRESET, ETIMEDOUT, ENOTFOUND); a tela "Informacoes do canal" mostra */
    return new Response(null, { status: r.error, headers: { 'Cache-Control': 'no-store', 'X-Err': String(r.code || '') } });
  }
  const h = r.headers;
  H['Content-Type'] = h['content-type'] || 'application/octet-stream';
  if (h['content-length']) H['Content-Length'] = h['content-length'];
  if (h['content-range']) H['Content-Range'] = h['content-range'];
  if (h['accept-ranges']) H['Accept-Ranges'] = h['accept-ranges'];
  H['X-Final-Url'] = r.finalUrl;
  if (r.status === 401 || r.status === 403) { /* diz quem recusou, para a tela mostrar o motivo certo */
    const sv = String(h.server || '').toLowerCase();
    H['X-Err'] = (h['cf-ray'] || /cloudflare/.test(sv)) ? 'CLOUDFLARE' : /ddos-guard/.test(sv) ? 'DDOSGUARD' : /akamai/.test(sv) ? 'AKAMAI' : '';
    const raw = String(r.head || '');
    const ti = /<title[^>]*>([^<]*)/i.exec(raw);
    const txt = raw.replace(/<(script|style)[\s\S]*?(<\/\1>|$)/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 320);
    let hostOnly = ''; try { hostOnly = new URL(r.finalUrl).host; } catch { /* sem endereco */ }
    const dg = ['host=' + hostOnly, 'ip=' + (r.ip || '-'), 'server=' + (h.server || '-'), 'tipo=' + (h['content-type'] || '-'), 'cf-ray=' + (h['cf-ray'] ? 'sim' : 'nao'), 'tentativas ' + (r.trace || []).join(' ; '), 'titulo: ' + (ti ? ti[1].trim() : '-'), 'texto: ' + txt].join(' | ').slice(0, 900);
    H['X-Diag'] = encodeURIComponent(dg); /* diagnostico: a tela "Informacoes do canal" mostra */
    if (H['X-Err'] === 'CLOUDFLARE' && r.cf && r.cf !== 'block') H['X-Cf'] = r.cf; /* motivo: 'challenge' ou codigo de erro da Cloudflare (1003, 1020...) */
  } /* o hls.js usa para montar os trechos depois de redirecionamentos */
  const img = /^image\//i.test(H['Content-Type']);
  H['Cache-Control'] = img && r.status === 200 ? 'public, max-age=604800' : 'no-store';
  if (NOBODY.has(r.status)) { r.body.resume(); return new Response(null, { status: r.status === 304 ? 200 : r.status, headers: H }); }
  const status = r.status < 200 || r.status > 599 ? 200 : r.status;
  if (status === 206 || H['Content-Range']) H['Accept-Ranges'] = H['Accept-Ranges'] || 'bytes';
  const len = Number(h['content-length']) || 0;
  const ahead = status === 206 || len > 2e6 ? VOD_AHEAD : LIVE_AHEAD;
  const body = Readable.toWeb(r.body, { strategy: { highWaterMark: ahead, size: (c) => c.byteLength } });
  return new Response(body, { status, statusText: r.message, headers: H });
}


/* ---------- Entrega com repeticao (trechos e listas do canal) ----------
   Servidores IPTV cortam conexoes no meio do trecho com frequencia. O player (hls.js) so baixa o trecho INTEIRO antes de usar,
   entao aqui o app baixa o trecho inteiro, e se a conexao cair no meio, repete (ate 3 vezes) sem o player perceber.
   Ao vivo sem tamanho (fluxo .ts continuo), filmes (Range) e imagens continuam em streaming, como antes. */
const MAXBUF = 12 * 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readAll(body, limit, signal, ms) {
  const chunks = []; let n = 0;
  const it = body[Symbol.asyncIterator]();
  const kill = () => { try { body.destroy(); } catch { /* ja fechou */ } };
  const to = setTimeout(kill, ms);
  if (signal) signal.addEventListener('abort', kill, { once: true });
  try {
    for (;;) {
      const x = await it.next();
      if (x.done) break;
      n += x.value.length; chunks.push(x.value);
      if (n > limit) return { big: true, chunks, it, n };
    }
  } finally {
    clearTimeout(to);
    if (signal) signal.removeEventListener('abort', kill);
  }
  return { buf: Buffer.concat(chunks, n), n };
}

function bufHeaders(r, len) {
  const h = r.headers;
  return { 'Content-Type': h['content-type'] || 'application/octet-stream', 'Content-Length': String(len), 'X-Final-Url': r.finalUrl, 'Cache-Control': 'no-store' };
}

async function serve(target, inHeaders, opt, Readable) {
  const signal = opt && opt.signal;
  const aborted = () => !!(signal && signal.aborted);
  const openRetry = async () => {
    let r, slowRetry = !!(opt && opt.slow); /* canal lento: 1 repeticao tambem quando o servidor nao respondeu a tempo (504) */
    for (let a = 0; a < 3; a++) {
      r = await open(target, inHeaders, opt);
      if (!r.error || aborted()) return r;
      if (r.error === 504 && slowRetry) { slowRetry = false; a--; continue; }
      if (r.error !== 502) return r;
      await sleep(250 * (a + 1)); /* falha de rede (reset, DNS): tenta de novo */
    }
    return r;
  };
  let r = await openRetry();
  const rg = pick(inHeaders, 'range');
  if (r.error || rg || r.status !== 200 || (opt && opt.image)) return toResponse(r, Readable);
  const ct = String(r.headers['content-type'] || '').toLowerCase();
  const len = Number(r.headers['content-length']) || 0;
  const isPl = /mpegurl/.test(ct);
  if (/^image\//.test(ct) || !(isPl || (len > 0 && len <= MAXBUF))) return toResponse(r, Readable);
  for (let a = 0; a < 3; a++) {
    let got;
    try { got = await readAll(r.body, isPl && !len ? 6 * 1024 * 1024 : MAXBUF, signal, 25000); } catch { got = null; }
    if (aborted()) return new Response(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    if (got && got.big) {
      /* lista enorme com tipo de playlist: entrega o que ja leu e segue em streaming */
      const rest = Readable.from((async function* () { for (const c of got.chunks) yield c; for (;;) { const x = await got.it.next(); if (x.done) return; yield x.value; } })());
      const H = bufHeaders(r, 0); delete H['Content-Length'];
      return new Response(Readable.toWeb(rest, { strategy: { highWaterMark: LIVE_AHEAD, size: (c) => c.byteLength } }), { status: 200, headers: H });
    }
    if (got && got.buf && (!len || got.n === len)) return new Response(got.buf, { status: 200, headers: bufHeaders(r, got.n) });
    /* chegou incompleto: a conexao caiu no meio. Abre de novo e baixa outra vez */
    if (a === 2) break;
    await sleep(200 * (a + 1));
    r = await openRetry();
    if (r.error || r.status !== 200) return toResponse(r, Readable);
  }
  return new Response(null, { status: 502, headers: { 'Cache-Control': 'no-store', 'X-Err': 'BODY' } });
}

/* ---------- Um canal por vez ----------
   Todo pedido de video leva c=<numero do canal aberto> (sempre crescente). Quando chega um numero maior, TUDO o que ainda
   estava aberto do canal anterior e cancelado na hora (trechos, lista, fluxo .ts). Assim nunca sobra conexao velha pendurada:
   servidores IPTV com limite de 1 ou 2 conexoes por login recusavam o canal novo depois de 2 ou 3 trocas rapidas.
   Pedido com numero MENOR que o atual (chegou atrasado de um canal que ja foi trocado) e cancelado sem nem sair para a internet.
   Pedido sem c= (capas, guia de programacao, listas) nao e afetado. */
function createChannelGate() {
  let tok = 0;
  let ac = new AbortController();
  return {
    signal(token, own) {
      const t = Number(token);
      if (!token || !Number.isFinite(t) || t <= 0) return own;
      if (t < tok) return AbortSignal.abort();
      if (t > tok) { tok = t; try { ac.abort(); } catch { /* ja cancelado */ } ac = new AbortController(); }
      return own ? AbortSignal.any([own, ac.signal]) : ac.signal;
    },
  };
}

module.exports = { open, setBrowserFetch, toResponse, serve, isPrivateIp, makeLookup, cleanUA, createChannelGate, parseExtra, SLOW_TIMEOUT };

