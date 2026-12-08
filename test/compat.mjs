// Teste de compatibilidade de formatos com o Chromium REAL do Electron: servidor IPTV falso com os casos que costumam quebrar
// em listas diferentes (User-Agent exigido, arquivo .mp4 que na verdade é HLS/TS, HTTP 403, página de erro, AVI, FLV, rtmp).
// Precisa de ffmpeg (libx264) e de Playwright (playwright-core) no PATH/node_modules, e de um display (no Linux: xvfb-run).
// Rodar: xvfb-run -a node test/compat.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
const require = createRequire(import.meta.url);
const { serve, parseExtra } = require('../lib/proxy');
const { chromium } = require('playwright-core');
const electronBin = require('electron');
const SRC = path.resolve('src');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg' };

const M = fs.mkdtempSync(path.join(os.tmpdir(), 'ascdesk-compat-'));
const ff = (args) => spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...args], { cwd: M });
const gen = [
  ff(['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', 'seg%d.ts', 'index.m3u8']),
  ff(['-movflags', '+faststart', 'file.mp4']), ff(['-f', 'mpegts', 'file.ts']), ff(['-f', 'flv', 'file.flv']),
];
if (gen.some((g) => g.status !== 0)) { console.log('ffmpeg não gerou a mídia de teste:', gen.map((g) => String(g.stderr)).join('\n')); process.exit(2); }
const rd = (f) => fs.readFileSync(path.join(M, f));

const hits = {};
const iptv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), ua = req.headers['user-agent'] || '', p = u.pathname, port = iptv.address().port;
  hits[p] = (hits[p] || 0) + 1;
  const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Content-Length': body.length }); res.end(body); };
  const file = (f, type) => {
    const body = rd(f), m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) { const a = +m[1], z = m[2] ? +m[2] : body.length - 1; res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${a}-${z}/${body.length}`, 'Content-Length': z - a + 1 }); return res.end(body.subarray(a, z + 1)); }
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': body.length }); res.end(body);
  };
  const seg = /^\/(?:hdr|vod)\/(seg\d+\.ts)$/.exec(p);
  if (p === '/list.m3u') {
    const b = `http://127.0.0.1:${port}`;
    return send(200, 'audio/x-mpegurl', Buffer.from(`#EXTM3U
#EXTINF:-1 group-title="Abertos",Canal UA da lista
#EXTVLCOPT:http-user-agent=Custom/1
#EXTVLCOPT:http-referrer=http://ref.test/
${b}/hdr/live.m3u8
#EXTINF:-1 group-title="Abertos",Canal Pipe
${b}/hdr/live.m3u8|User-Agent=Custom/1&Referer=http://ref.test/
#EXTINF:-1 group-title="Abertos",Canal FLV
${b}/live/u/p/f.flv
#EXTINF:-1 group-title="Abertos",Canal exige VLC
${b}/live/u/p/vlc.m3u8
#EXTINF:-1 group-title="Abertos",Canal fora
${b}/live/u/p/gone.m3u8
#EXTINF:-1 group-title="Abertos",Canal RTMP
rtmp://srv.test/live/x
#EXTINF:-1 group-title="Filmes",Filme HLS disfarçado
${b}/movie/u/p/hls.mp4
#EXTINF:-1 group-title="Filmes",Filme TS disfarçado
${b}/movie/u/p/ts.mp4
#EXTINF:-1 group-title="Filmes",Filme UA VLC
${b}/movie/u/p/vlc.mp4
#EXTINF:-1 group-title="Filmes",Filme 403
${b}/movie/u/p/forbidden.mp4
#EXTINF:-1 group-title="Filmes",Filme pagina
${b}/movie/u/p/html.mp4
#EXTINF:-1 group-title="Filmes",Filme AVI
${b}/movie/u/p/old.mp4
#EXTINF:-1 group-title="Adultos",Canal Adulto Um
${b}/live/u/p/a1.m3u8
#EXTINF:-1 group-title="Filmes Adultos",Filme Adulto Dois
${b}/movie/u/p/a2.mp4
#EXTINF:-1 group-title="Filmes",Filme normal
${b}/movie/u/p/ok.mp4
`));
  }
  if (p === '/live/u/p/vlc.m3u8') { if (!ua.startsWith('VLC/')) { res.writeHead(403); return res.end('no'); } return send(200, 'application/vnd.apple.mpegurl', Buffer.from(rd('index.m3u8').toString().replace(/seg(\d+)\.ts/g, '/vod/seg$1.ts'))); }
  if (p === '/live/u/p/gone.m3u8') { res.writeHead(404); return res.end('no'); }
  if (p === '/hdr/live.m3u8') { if (ua !== 'Custom/1' || req.headers.referer !== 'http://ref.test/') { res.writeHead(403); return res.end('no'); } return send(200, 'application/vnd.apple.mpegurl', rd('index.m3u8')); }
  if (p === '/vod/hls.m3u8' || p === '/movie/u/p/hls.mp4') return send(200, 'application/vnd.apple.mpegurl', Buffer.from(rd('index.m3u8').toString().replace(/seg(\d+)\.ts/g, '/vod/seg$1.ts')));
  if (seg) { if (p.startsWith('/hdr/') && ua !== 'Custom/1') { res.writeHead(403); return res.end(); } return file(seg[1], 'video/mp2t'); }
  if (p === '/movie/u/p/ts.mp4') return file('file.ts', 'video/mp4');
  if (p === '/movie/u/p/ok.mp4') return file('file.mp4', 'video/mp4');
  if (p === '/movie/u/p/vlc.mp4') { if (!ua.startsWith('VLC/')) { res.writeHead(403); return res.end('no'); } return file('file.mp4', 'video/mp4'); }
  if (p === '/movie/u/p/forbidden.mp4') { res.writeHead(403); return res.end('no'); }
  if (p === '/movie/u/p/html.mp4') return send(200, 'text/html', Buffer.from('<html><body>Limite de conexoes atingido</body></html>'));
  if (p === '/movie/u/p/old.mp4') return send(200, 'video/x-msvideo', Buffer.concat([Buffer.from('RIFF\0\0\0\0AVI LIST'), Buffer.alloc(4000)]));
  if (p === '/live/u/p/f.flv') return file('file.flv', 'video/x-flv');
  res.writeHead(404); res.end();
}).listen(0, '127.0.0.1');

const app = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/__p' || u.pathname === '/__i') {
    const ac = new AbortController(); res.on('close', () => ac.abort());
    const resp = await serve(u.searchParams.get('u'), { ...req.headers }, { allowPrivate: true, extra: parseExtra(u.searchParams.get('h')), signal: ac.signal }, Readable);
    res.writeHead(resp.status, Object.fromEntries(resp.headers));
    if (resp.body) Readable.fromWeb(resp.body).pipe(res); else res.end();
    return;
  }
  const f = path.join(SRC, u.pathname === '/' ? '/index.html' : u.pathname);
  if (!f.startsWith(SRC) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); res.end(fs.readFileSync(f));
}).listen(0, '127.0.0.1');
await new Promise((r) => setTimeout(r, 200));
const base = `http://127.0.0.1:${app.address().port}`, ip = iptv.address().port;

const mock = () => {
  window.__epgMs = 99999; window.__cacheMs = 99999;
  window.ascDesk = {
    version: async () => ({ name: '1.0.5', code: 1000005, packaged: true }),
    wrap: async ({ data }) => ({ data: 'W' + data }), unwrap: async ({ data }) => ({ data: data.slice(1) }),
    screen: async () => {}, notify: async () => {}, cancelNotify: async () => {}, checkUpdate: async () => ({ state: 'none' }),
    downloadUpdate: async () => true, installUpdate: async () => {}, onUpdate: () => () => {}, setFullscreen: async () => {}, onFullscreen: () => () => {},
  };
};

const mainJs = path.join(M, 'main.cjs');
fs.writeFileSync(mainJs, "const { app, BrowserWindow } = require('electron'); app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required'); app.whenReady().then(() => { new BrowserWindow({ width: 1280, height: 760, webPreferences: { backgroundThrottling: false } }).loadURL('about:blank'); });");
const el = spawn(electronBin, ['--no-sandbox', '--remote-debugging-port=9339', '--disable-gpu', mainJs], { stdio: 'ignore' });
let b;
for (let i = 0; i < 60 && !b; i++) { try { b = await chromium.connectOverCDP('http://127.0.0.1:9339'); } catch { await new Promise((r) => setTimeout(r, 500)); } }
if (!b) { console.log('Não consegui conectar ao Electron.'); el.kill(); process.exit(2); }
const ctx = b.contexts()[0], p = ctx.pages()[0], errs = [];
p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
await ctx.addInitScript(mock);
const ok = (c, msg) => { if (!c) { errs.push('FALHOU: ' + msg); console.log('  ✗', msg); } else console.log('  ✓', msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await p.goto(base + '/index.html'); await p.waitForSelector('#add:not([hidden])', { timeout: 15000 });
await p.click('#m2'); await p.fill('#u', `http://127.0.0.1:${ip}/list.m3u`); await p.click('#go');
await p.waitForSelector('#app:not([hidden])', { timeout: 15000 });

const open = (tab, name) => p.evaluate(([t, n]) => { const l = S.by[t]; play(l.find((i) => i.n === n), l); }, [tab, name]);
const closeP = () => p.evaluate(() => { if (!P.hidden) close(); });
const playing = (ms = 25000) => p.waitForFunction(() => !V.paused && V.readyState >= 2 && V.currentTime > 0.5, null, { timeout: ms, polling: 250 }).then(() => true, () => false);
const banner = () => p.evaluate(() => ({ hidden: document.querySelector('#pm').hidden, t: document.querySelector('#pmt').textContent, s: document.querySelector('#pms').textContent }));
const waitBanner = async (re, ms = 20000) => { const t0 = Date.now(); let x; while (Date.now() - t0 < ms) { x = await banner(); if (!x.hidden && re.test(x.t + ' ' + x.s)) return x; await sleep(300); } return x; };

console.log('Lista carregada:', await p.evaluate(() => S.items.length), 'itens;', await p.evaluate(() => S.items.filter((i) => i.h).length), 'com cabeçalhos próprios');
ok(await p.evaluate(() => S.items.length) === 15, '15 itens lidos da lista');

let x;
console.log('\nPágina inicial e controle parental desligado');
for (const [ns, msg] of [[10, 'sem controle parental']]) {
  const r = await p.evaluate(() => { home(); const all = [...(S.reco || []), ...Object.values(S.rails).flat()]; return { ad: all.filter((i) => i.ad).map((i) => i.n), reco: (S.reco || []).length, total: all.length, adItems: S.items.filter((i) => i.ad).length }; });
  ok(r.adItems === 2 && r.reco > 0 && r.total > 0, `lista tem 2 itens adultos detectados e a página inicial tem conteúdo (${msg})`);
  ok(r.ad.length === 0, 'carrossel e fileiras da página inicial NÃO mostram conteúdo adulto');
}
console.log('\nAo vivo');
await open('tv', 'Canal UA da lista'); ok(await playing(), 'HLS que exige User-Agent e Referer da lista (#EXTVLCOPT) abre'); await closeP();
await open('tv', 'Canal Pipe'); ok(await playing(), 'HLS com "url|User-Agent=...&Referer=..." abre'); await closeP();
await open('tv', 'Canal FLV'); ok(await playing(), 'canal .flv abre (mpegts.js em modo FLV)'); await closeP();
await open('tv', 'Canal exige VLC'); ok(await playing(40000), 'canal ao vivo que recusa o UA padrão (403) abre sozinho com a identificação alternativa'); await closeP();
await open('tv', 'Canal fora'); x = await waitBanner(/não existe mais/, 30000); ok(/Canal indisponível/.test(x.t) && /não existe mais.*HTTP 404/.test(x.s), 'canal que sumiu (404): o aviso diz o motivo (' + x.s + ')'); await closeP();
await open('tv', 'Canal RTMP'); x = await waitBanner(/Protocolo/, 5000); ok(/Protocolo não suportado/.test(x.t), 'rtmp:// avisa e para (sem ficar reconectando)'); await sleep(3500); x = await banner(); ok(/Protocolo/.test(x.t), 'continua parado depois de alguns segundos'); await closeP();

console.log('\nFilmes e séries');
await open('movie', 'Filme normal'); const okm = await playing(); if (!okm) console.log('   estado:', JSON.stringify(await p.evaluate(() => ({ e: V.error && [V.error.code, V.error.message], rs: V.readyState, t: V.currentTime, paused: V.paused, src: V.currentSrc.slice(0, 80), elog: ELOG.slice(-5), cur: cur && cur.u, PIPE, hits: 0, pm: document.querySelector('#pmt').textContent })))); ok(okm, 'MP4 normal continua abrindo'); await closeP();
await open('movie', 'Filme HLS disfarçado'); ok(await playing(), '.mp4 que na verdade é HLS: detecta pelo conteúdo e abre'); await closeP();
await open('movie', 'Filme TS disfarçado'); ok(await playing(), '.mp4 que na verdade é MPEG-TS: detecta e abre'); await closeP();
hits['/movie/u/p/vlc.mp4'] = 0;
await open('movie', 'Filme UA VLC'); ok(await playing(), 'servidor que recusa o UA padrão (403) abre com a identificação alternativa'); await closeP();
await open('movie', 'Filme 403'); x = await waitBanner(/recusou/); ok(/recusou o acesso \(HTTP 403\)/.test(x.t), 'HTTP 403: mostra o motivo real, não "formato não suportado" (' + x.t + ')'); await closeP();
await open('movie', 'Filme pagina'); x = await waitBanner(/não entregou/); ok(/não entregou o vídeo/.test(x.t), 'página HTML no lugar do arquivo: explica (' + x.t + ')'); await closeP();
await open('movie', 'Filme AVI'); x = await waitBanner(/AVI/); ok(/AVI/.test(x.t), 'AVI: diz que o formato não existe aqui (' + x.t + ')'); await closeP();
console.log('\nUA lembrado: ', await p.evaluate(() => localStorage.asc_ua));

await b.close().catch(() => {}); el.kill(); iptv.close(); app.close();
if (errs.length) { console.log('\n' + errs.join('\n')); process.exit(1); }
console.log('\nTudo certo.'); process.exit(0);
