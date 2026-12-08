'use strict';
/* Pedido pela rede do Chromium (electron.net): mesma "impressao digital" de um navegador (TLS, HTTP/2, ordem dos cabecalhos).
   Serve de plano B quando o servidor recusa o Node (HTTP 403). Devolve o mesmo formato de proxy.open():
   {status, message, headers, finalUrl, body} ou null se nao deu.
   Redirecionamentos sao seguidos aqui, um a um, e cada endereco novo passa pela trava de enderecos locais (guard). */
const { PassThrough } = require('stream');
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

function makeBrowserFetch({ net, session }) {
  /* Um pedido so. Resolve {redirect: url}, {res, req} ou null */
  function once(url, headers, opt, holder) {
    return new Promise((resolve) => {
      let done = false;
      const fin = (v) => { if (done) return; done = true; resolve(v); };
      let req;
      try { req = net.request({ method: 'GET', url, redirect: 'manual', session, useSessionCookies: false, credentials: 'omit' }); } catch { return fin(null); }
      holder.req = req;
      req.setHeader('User-Agent', CHROME_UA);
      for (const k of Object.keys(headers || {})) { try { req.setHeader(k, headers[k]); } catch { /* cabecalho que o Chromium nao deixa mudar */ } }
      req.on('redirect', (status, method, to) => { fin({ redirect: to }); try { req.abort(); } catch { /* ja fechou */ } });
      req.on('error', () => fin(null));
      req.on('response', (res) => fin({ res, req }));
      req.end();
    });
  }
  return async function browserFetch(target, headers, opt = {}) {
    const holder = { req: null };
    const kill = () => { try { holder.req && holder.req.abort(); } catch { /* ja fechou */ } };
    const timer = setTimeout(kill, opt.timeout || 15000);
    const onAbort = () => kill();
    if (opt.signal) { if (opt.signal.aborted) { clearTimeout(timer); return null; } opt.signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      let url = target;
      for (let hop = 0; hop < 7; hop++) {
        const r = await once(url, headers, opt, holder);
        if (!r) return null;
        if (r.redirect) {
          if (opt.guard && !(await opt.guard(r.redirect))) return null;
          url = r.redirect;
          continue;
        }
        clearTimeout(timer);
        const res = r.res, h = {};
        for (const k of Object.keys(res.headers || {})) { const v = res.headers[k]; h[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v; }
        const body = new PassThrough({ highWaterMark: 1024 * 1024 });
        res.on('error', () => body.destroy());
        res.on('aborted', () => body.destroy());
        res.pipe(body);
        body.on('close', kill);
        if (opt.signal) opt.signal.addEventListener('abort', () => body.destroy(), { once: true });
        return { status: res.statusCode, message: res.statusMessage || '', headers: h, finalUrl: url, body };
      }
      return null;
    } finally {
      clearTimeout(timer);
      if (opt.signal) opt.signal.removeEventListener('abort', onAbort);
    }
  };
}
module.exports = { makeBrowserFetch, CHROME_UA };
