'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { Readable } = require('stream');
const { open, toResponse, serve, isPrivateIp, SLOW_TIMEOUT } = require('../lib/proxy');

function server(handler) {
  return new Promise((res) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => res(s)); });
}
const base = (s) => `http://127.0.0.1:${s.address().port}`;

test('isPrivateIp reconhece enderecos locais', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.20.1.1', '169.254.1.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '0:0::ffff:7f00:1', '::ffff:c0a8:1', '100.64.0.1'])
    assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '::ffff:808:808', '2606:4700::1111'])
    assert.ok(!isPrivateIp(ip), ip);
});

test('bloqueia loopback, rede local e esquemas invalidos', async () => {
  assert.strictEqual((await open('http://127.0.0.1:1/x')).error, 403);
  assert.strictEqual((await open('http://192.168.1.10/x')).error, 403);
  assert.strictEqual((await open('http://[::1]/x')).error, 403);
  assert.strictEqual((await open('file:///etc/passwd')).error, 400);
  assert.strictEqual((await open('ftp://x/y')).error, 400);
  assert.strictEqual((await open('nao e url')).error, 400);
  assert.strictEqual((await open('http://localhost:1/x')).error, 403);
});

test('busca, segue redirecionamento e repassa Range', async () => {
  const s = await server((req, res) => {
    if (req.url === '/r') { res.writeHead(302, { Location: '/final.m3u8' }); return res.end(); }
    if (req.url === '/final.m3u8') {
      assert.strictEqual(req.headers.range, 'bytes=0-4');
      assert.strictEqual(req.headers['accept-encoding'], 'identity');
      res.writeHead(206, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Range': 'bytes 0-4/10' });
      return res.end('hello');
    }
    res.writeHead(404); res.end('nf');
  });
  const r = await open(base(s) + '/r', { Range: 'bytes=0-4', 'User-Agent': 'X' }, { allowPrivate: true });
  assert.strictEqual(r.status, 206);
  assert.ok(r.finalUrl.endsWith('/final.m3u8'));
  const resp = toResponse(r, Readable);
  assert.strictEqual(resp.status, 206);
  assert.strictEqual(resp.headers.get('x-final-url'), r.finalUrl);
  assert.strictEqual(resp.headers.get('content-range'), 'bytes 0-4/10');
  assert.strictEqual(await resp.text(), 'hello');
  const nf = await open(base(s) + '/nao', {}, { allowPrivate: true });
  assert.strictEqual(nf.status, 404);
  assert.strictEqual(toResponse(nf, Readable).status, 404);
  s.close();
});

test('loop de redirecionamento vira 508 e servidor fora do ar vira 502', async () => {
  const s = await server((req, res) => { res.writeHead(302, { Location: '/' }); res.end(); });
  assert.strictEqual((await open(base(s) + '/', {}, { allowPrivate: true })).error, 508);
  const port = s.address().port; s.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual((await open(`http://127.0.0.1:${port}/`, {}, { allowPrivate: true })).error, 502);
});

test('fluxo longo (live) e cancelamento nao travam', async () => {
  let closed = false;
  const s = await server((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    const t = setInterval(() => res.write('x'.repeat(1000)), 5);
    req.on('close', () => { closed = true; clearInterval(t); });
  });
  const r = await open(base(s) + '/live.ts', {}, { allowPrivate: true });
  const reader = toResponse(r, Readable).body.getReader();
  const a = await reader.read();
  assert.ok(a.value.length > 0);
  await reader.cancel();
  await new Promise((r2) => setTimeout(r2, 200));
  assert.ok(closed, 'conexao de origem deve fechar ao cancelar');
  s.close();
});

test('filme: le adiantado (buffer grande) e entrega o arquivo inteiro sem corromper', async () => {
  const total = 40 * 1024 * 1024;
  const s = await server((req, res) => {
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': total, 'Content-Range': `bytes 0-${total - 1}/${total}` });
    let sent = 0; const chunk = Buffer.alloc(64 * 1024, 7);
    (function w() { while (sent < total) { sent += chunk.length; if (!res.write(chunk)) return res.once('drain', w); } res.end(); })();
  });
  const r = await open(base(s) + '/m.mp4', {}, { allowPrivate: true });
  const resp = toResponse(r, Readable);
  assert.strictEqual(resp.headers.get('accept-ranges'), 'bytes');
  /* ninguem esta lendo: o proxy deve encher o buffer sozinho (espera ate 8 s, para nao falhar em maquina lenta) */
  for (let i = 0; i < 80 && r.body.socket.bytesRead < 10 * 1024 * 1024; i++) await new Promise((x) => setTimeout(x, 100));
  const ahead = r.body.socket.bytesRead;
  assert.ok(ahead >= 10 * 1024 * 1024, `leu so ${(ahead / 1048576).toFixed(1)} MB na frente`);
  let n = 0; for await (const c of Readable.fromWeb(resp.body)) n += c.length;
  assert.strictEqual(n, total);
  s.close();
});

test('serve: trecho cortado no meio e baixado de novo sem o player perceber', async () => {
  const http = require('http');
  let n = 0;
  const srv = http.createServer((q, r) => {
    n++;
    const body = Buffer.alloc(500000, 1);
    r.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length });
    if (n % 2 === 1) { r.write(body.subarray(0, 100000)); setTimeout(() => r.socket.destroy(), 30); return; }
    r.end(body);
  });
  await new Promise((ok) => srv.listen(0, ok));
  const { serve } = require('../lib/proxy');
  const res = await serve('http://127.0.0.1:' + srv.address().port + '/s.ts', {}, { allowPrivate: true }, Readable);
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.arrayBuffer()).byteLength, 500000);
  srv.close();
});

test('canal lento (24 h / adulto): espera mais e repete uma vez quando o servidor nao responde a tempo', async () => {
  assert.ok(SLOW_TIMEOUT > 15000, 'o modo lento espera mais que os 15 s do modo normal');
  let hits = 0;
  const s = await server((req, res) => {
    hits++;
    if (hits === 1) return; /* primeiro pedido: o servidor esta montando a fila e nao responde */
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': '8' });
    res.end('#EXTM3U\n');
  });
  const url = base(s) + '/x.m3u8';
  /* canal comum: 1 pedido, nao respondeu -> 504 */
  const n = await serve(url, {}, { allowPrivate: true, timeout: 300 }, Readable);
  assert.strictEqual(n.status, 504);
  assert.strictEqual(hits, 1);
  /* canal lento: o app repete e consegue */
  hits = 0;
  const w = await serve(url, {}, { allowPrivate: true, timeout: 300, slow: true }, Readable);
  assert.strictEqual(w.status, 200);
  assert.strictEqual(await w.text(), '#EXTM3U\n');
  assert.strictEqual(hits, 2);
  s.closeAllConnections(); s.close();
});

test('canal lento: so repete uma vez (nao insiste sem fim em servidor que nao responde)', async () => {
  let hits = 0;
  const s = await server(() => { hits++; }); /* nunca responde */
  const r = await serve(base(s) + '/x.m3u8', {}, { allowPrivate: true, timeout: 200, slow: true }, Readable);
  assert.strictEqual(r.status, 504);
  assert.strictEqual(hits, 2);
  s.closeAllConnections(); s.close();
});

test('cabeçalhos por canal: só User-Agent, Referer, Origin e Cookie, sem quebra de linha', () => {
  const { parseExtra } = require('../lib/proxy');
  assert.strictEqual(parseExtra(''), null);
  assert.strictEqual(parseExtra('nao e json'), null);
  assert.strictEqual(parseExtra('[]'), null);
  assert.strictEqual(parseExtra('x'.repeat(5000)), null);
  assert.strictEqual(parseExtra(JSON.stringify({ authorization: 'Bearer x', host: 'evil' })), null, 'outros cabeçalhos são descartados');
  const r = parseExtra(JSON.stringify({ ua: 'VLC/3\r\nX-Injetado: 1', rf: 'http://r.com/', og: 5, ck: 'a=b', host: 'evil' }));
  assert.deepStrictEqual(r, { ua: 'VLC/3X-Injetado: 1', rf: 'http://r.com/', ck: 'a=b' });
  assert.strictEqual(parseExtra(JSON.stringify({ ua: 'y'.repeat(900) })).ua.length, 512);
});

test('cabeçalhos por canal chegam ao servidor; sem eles, o UA do Electron vira o de um Chrome comum', async () => {
  let seen = null;
  const s = await server((req, res) => { seen = req.headers; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
  await open(base(s) + '/a', { 'user-agent': 'asc-desk/1.0 Electron/33' }, { allowPrivate: true });
  assert.match(seen['user-agent'], /Chrome/);
  assert.strictEqual(seen.referer, undefined);
  await open(base(s) + '/a', { 'user-agent': 'asc-desk/1.0 Electron/33', referer: 'app://asc/' }, { allowPrivate: true, extra: { ua: 'VLC/3.0.20 LibVLC/3.0.20', rf: 'http://ref.com/', og: 'http://o.com', ck: 'k=v' } });
  assert.strictEqual(seen['user-agent'], 'VLC/3.0.20 LibVLC/3.0.20');
  assert.strictEqual(seen.referer, 'http://ref.com/', 'o Referer do app (app://asc/) nunca vai para o servidor; só o que a lista pediu');
  assert.strictEqual(seen.origin, 'http://o.com');
  assert.strictEqual(seen.cookie, 'k=v');
  s.close();
});

test('cookie da lista não segue redirecionamento para outro servidor', async () => {
  let cookieB = 'nao chegou', uaB = '';
  const b = await server((req, res) => { cookieB = req.headers.cookie; uaB = req.headers['user-agent']; res.writeHead(200); res.end('b'); });
  const a = await server((req, res) => { res.writeHead(302, { Location: `http://localhost:${b.address().port}/` }); res.end(); });
  /* "localhost" é outro host que 127.0.0.1: o cookie não pode ir junto, o User-Agent pode */
  const r = await open(`http://127.0.0.1:${a.address().port}/`, {}, { allowPrivate: true, extra: { ua: 'UA-X', ck: 'segredo=1' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(cookieB, undefined);
  assert.strictEqual(uaB, 'UA-X');
  a.close(); b.close();
});

test('servidor que recusa o app (403): tenta outras identificacoes e lembra a que funcionou', async () => {
  const seen = [];
  const s = await server((req, res) => {
    const ua = req.headers['user-agent'] || ''; seen.push(ua);
    if (/IPTVSmartersPro/.test(ua)) { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.end('ok'); } else { res.writeHead(403); res.end('no'); }
  });
  const r = await open(base(s) + '/live/u/p/1.ts', { 'user-agent': 'asc-desk/1.0 Electron/33' }, { allowPrivate: true });
  assert.strictEqual(r.status, 200);
  r.body.resume();
  seen.length = 0;
  const r2 = await open(base(s) + '/live/u/p/2.ts', { 'user-agent': 'asc-desk/1.0 Electron/33' }, { allowPrivate: true });
  assert.strictEqual(r2.status, 200);
  assert.strictEqual(seen.length, 1, 'lembra a identificacao e vai direto');
  r2.body.resume(); s.close();
});

test('plano B: quando nenhuma identificacao serve, refaz pela rede do Chromium e lembra o servidor', async () => {
  const { setBrowserFetch } = require('../lib/proxy');
  let viaB = 0, viaNode = 0;
  const s = await server((req, res) => { viaNode++; res.writeHead(403, { Server: 'cloudflare' }); res.end('no'); });
  setBrowserFetch(async (url) => { viaB++; return { status: 200, message: 'OK', headers: { 'content-type': 'video/mp2t' }, finalUrl: url, body: Readable.from([Buffer.from('ok')]) }; });
  const r = await open(base(s) + '/live/u/p/9.ts', {}, { allowPrivate: true });
  assert.strictEqual(r.status, 200);
  r.body.resume();
  const nodeBefore = viaNode;
  const r2 = await open(base(s) + '/live/u/p/10.ts', {}, { allowPrivate: true });
  assert.strictEqual(r2.status, 200);
  assert.strictEqual(viaNode, nodeBefore, 'segundo pedido vai direto pelo Chromium');
  assert.strictEqual(viaB, 2);
  r2.body.resume(); setBrowserFetch(null); s.close();
});

test('403 de Cloudflare vira X-Err=CLOUDFLARE para a tela explicar o motivo', async () => {
  const s = await server((req, res) => { res.writeHead(403, { Server: 'cloudflare' }); res.end('no'); });
  const r = await open(base(s) + '/x.ts', {}, { allowPrivate: true });
  const resp = toResponse(r, Readable);
  assert.strictEqual(resp.status, 403);
  assert.strictEqual(resp.headers.get('x-err'), 'CLOUDFLARE');
  s.close();
});

test('Cloudflare: a pagina de bloqueio revela o motivo (desafio, erro 1020, 1003) sem perder o corpo', async () => {
  const cases = [
    [{ Server: 'cloudflare', 'cf-mitigated': 'challenge' }, '<html>Just a moment...</html>', 'challenge'],
    [{ Server: 'cloudflare' }, 'error code: 1020', '1020'],
    [{ Server: 'cloudflare' }, '<span class="cf-error-code">1003</span>', '1003'],
    [{ Server: 'cloudflare' }, 'no', null],
  ];
  for (const [hd, body, want] of cases) {
    const s = await server((req, res) => { res.writeHead(403, hd); res.end(body); });
    const r = await open(base(s) + '/x.ts', {}, { allowPrivate: true });
    const resp = toResponse(r, Readable);
    assert.strictEqual(resp.status, 403);
    assert.strictEqual(resp.headers.get('x-err'), 'CLOUDFLARE');
    assert.strictEqual(resp.headers.get('x-cf'), want);
    assert.strictEqual(await resp.text(), body);
    s.close();
  }
});

test('403 que nao e da Cloudflare nao ganha rotulo de Cloudflare', async () => {
  const s = await server((req, res) => { res.writeHead(403, { Server: 'nginx' }); res.end('error code: 1020'); });
  const r = await open(base(s) + '/x.ts', {}, { allowPrivate: true });
  assert.strictEqual(toResponse(r, Readable).headers.get('x-err'), '');
  s.close();
});

test('lista com User-Agent proprio e 403: ainda tenta o plano B (Chromium) com o mesmo nome', async () => {
  const { setBrowserFetch } = require('../lib/proxy');
  const s = await server((req, res) => { res.writeHead(403, { Server: 'cloudflare' }); res.end('x'); });
  let seen = null;
  setBrowserFetch(async (url, headers) => { seen = headers; return { status: 200, message: 'OK', headers: { 'content-type': 'video/mp2t' }, finalUrl: url, body: Readable.from([Buffer.from('ok')]) }; });
  const r = await open(base(s) + '/a.ts', {}, { allowPrivate: true, extra: { ua: 'MeuPlayer/1.0' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(seen['User-Agent'], 'MeuPlayer/1.0');
  setBrowserFetch(null);
  s.close();
});

test('plano B: o Chromium tambem tenta identificacoes de app (okhttp...) e lembra qual serviu', async () => {
  const { setBrowserFetch } = require('../lib/proxy');
  const s = await server((req, res) => { res.writeHead(403, { Server: 'cloudflare' }); res.end('x'); });
  const seen = [];
  setBrowserFetch(async (url, headers) => {
    seen.push(headers['User-Agent'] || '(padrao)');
    const ok = headers['User-Agent'] === 'ExoPlayerLib/2.19.1';
    return { status: ok ? 200 : 403, message: '', headers: { 'content-type': 'video/mp2t', server: 'cloudflare' }, finalUrl: url, body: Readable.from([Buffer.from('ok')]) };
  });
  const r = await open(base(s) + '/m/1.mp4', {}, { allowPrivate: true });
  assert.strictEqual(r.status, 200);
  r.body.resume();
  seen.length = 0;
  const r2 = await open(base(s) + '/m/2.mp4', {}, { allowPrivate: true });
  assert.strictEqual(r2.status, 200);
  assert.deepStrictEqual(seen, ['ExoPlayerLib/2.19.1'], 'vai direto pela identificacao que serviu');
  r2.body.resume(); setBrowserFetch(null); s.close();
});
