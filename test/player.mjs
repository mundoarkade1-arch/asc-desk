// Teste do player com VÍDEO DE VERDADE: servidor IPTV falso (HLS fMP4 VP9/Opus gerado pelo ffmpeg) + app real (src/) + proxy (lib/proxy.js).
// Cobre os canais 24 h / adultos (servidor lento para começar, transmissão que termina e recomeça) e a reconexão automática
// (canal fora do ar que volta sozinho, perda de sinal no meio). Precisa de Playwright e de ffmpeg no PATH.
// Rodar: npm run test:player   (leva ~2 minutos: vários cenários esperam o tempo real de tentativa do player)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
const require = createRequire(import.meta.url);
const { serve } = require('../lib/proxy');
const { chromium } = require('playwright');
const SRC = path.resolve('src');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg' };

/* ---------- mídia de teste: 10 s de vídeo em trechos de 2 s ---------- */
const MEDIA = fs.mkdtempSync(path.join(os.tmpdir(), 'ascdesk-media-'));
const ff = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '10',
  '-c:v', 'libvpx-vp9', '-b:v', '150k', '-g', '30', '-keyint_min', '30', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-c:a', 'libopus', '-b:a', '48k',
  '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'seg%d.m4s', 'index.m3u8'], { cwd: MEDIA });
if (ff.error || ff.status !== 0) { console.log('Não consegui gerar o vídeo de teste (ffmpeg com libvpx-vp9 e libopus é necessário).', ff.error || String(ff.stderr)); process.exit(2); }

/* ---------- servidor IPTV falso: cada canal tem um "estado" que o teste muda ---------- */
const mk = () => ({ delay: 0, down: false, noend: false, manifest: 0, seg: 0 });
const ch = { normal: mk(), loop: mk() };
const reset = () => { for (const c of Object.values(ch)) Object.assign(c, mk()); };
const iptv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const port = iptv.address().port;
  if (u.pathname === '/list.m3u') {
    res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
    return res.end(`#EXTM3U\n#EXTINF:-1 group-title="Abertos",Canal Normal\nhttp://127.0.0.1:${port}/ch/normal/index.m3u8\n#EXTINF:-1 group-title="CANAIS 24 HORAS",Chaves 24h\nhttp://127.0.0.1:${port}/ch/loop/index.m3u8\n`);
  }
  const m = u.pathname.match(/^\/ch\/(normal|loop)\/(index\.m3u8|init\.mp4|seg\d+\.m4s)$/);
  if (!m) { res.writeHead(404); return res.end(); }
  const c = ch[m[1]], f = m[2]; const pl = f === 'index.m3u8';
  if (pl) c.manifest++; else c.seg++;
  if (c.down) { res.writeHead(503); return res.end('down'); }
  const send = () => {
    if (res.destroyed) return;
    let body = fs.readFileSync(path.join(MEDIA, f));
    if (pl) { let t = body.toString(); if (c.noend) t = t.replace('#EXT-X-ENDLIST\n', '').replace('#EXT-X-PLAYLIST-TYPE:VOD\n', ''); body = Buffer.from(t); }
    res.writeHead(200, { 'Content-Type': pl ? 'application/vnd.apple.mpegurl' : 'video/mp4', 'Content-Length': body.length });
    res.end(body);
  };
  if (pl && c.delay) setTimeout(send, c.delay); else send();
}).listen(0, '127.0.0.1');

/* ---------- o app (src/) + proxy como no main.js ---------- */
const app = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/__p' || u.pathname === '/__i') {
    const ac = new AbortController(); res.on('close', () => ac.abort());
    const resp = await serve(u.searchParams.get('u'), { ...req.headers }, { allowPrivate: true, slow: u.searchParams.get('s') === '1', signal: ac.signal }, Readable);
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
    screen: async () => {}, notify: async () => {}, cancelNotify: async () => {},
    checkUpdate: async () => ({ state: 'none' }), downloadUpdate: async () => true, installUpdate: async () => {}, onUpdate: () => () => {},
    setFullscreen: async () => {}, onFullscreen: () => () => {},
  };
};

const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const p = await (await b.newContext({ viewport: { width: 1280, height: 760 } })).newPage(); const errs = [];
p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
await p.addInitScript(mock);
const ok = (c, msg) => { if (!c) { errs.push('FALHOU: ' + msg); console.log('  ✗', msg); } else console.log('  ✓', msg); };
const info = (msg) => console.log('  ℹ', msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const playing = (lo = 1, hi = 1e9) => p.waitForFunction(([a, z]) => !V.paused && V.readyState >= 2 && V.currentTime > a && V.currentTime < z, [lo, hi], { timeout: 60000, polling: 250 });
const openCh = (name) => p.evaluate((n) => play(S.by.tv.find((i) => i.n === n), S.by.tv), name);
const closeP = () => p.evaluate(() => { if (!P.hidden) close(); });
const banner = () => p.evaluate(() => ({ hidden: document.querySelector('#pm').hidden, t: document.querySelector('#pmt').textContent, s: document.querySelector('#pms').textContent }));
const hist = (re) => p.evaluate((r) => window.__pml.some((t) => new RegExp(r).test(t)), re.source);

await p.goto(base + '/index.html'); await p.waitForSelector('#add:not([hidden])', { timeout: 10000 });
await p.click('#m2'); await p.fill('#u', `http://127.0.0.1:${ip}/list.m3u`); await p.click('#go');
await p.waitForSelector('#app:not([hidden])', { timeout: 10000 });
await p.evaluate(() => {
  window.__pml = [];
  new MutationObserver(() => { const m = document.querySelector('#pm'); if (!m.hidden) window.__pml.push(document.querySelector('#pmt').textContent + ' | ' + document.querySelector('#pms').textContent); })
    .observe(document.querySelector('#pm'), { subtree: true, childList: true, attributes: true, characterData: true });
});

console.log('\n1) Detecção de canais 24 h / adultos');
const det = await p.evaluate(() => [
  [{ t: 'tv', g: 'CANAIS 24 HORAS', n: 'Chaves' }, true], [{ t: 'tv', g: 'Desenhos', n: 'Chaves 24h' }, true], [{ t: 'tv', g: 'Series', n: 'Simpsons 24/7' }, true],
  [{ t: 'tv', g: 'Canais | 24H', n: 'Tom e Jerry' }, true], [{ t: 'tv', g: 'ADULTOS', n: 'Filme X', ad: 1 }, true], [{ t: 'tv', g: 'Filmes', n: 'Maratona Rocky' }, true],
  [{ t: 'tv', g: 'Esportes', n: 'ESPN HD' }, false], [{ t: 'tv', g: 'Abertos', n: 'Globo' }, false], [{ t: 'tv', g: 'Filmes e Series', n: 'HBO' }, false],
  [{ t: 'tv', g: 'Filmes', n: 'Telecine Premium' }, false], [{ t: 'tv', g: 'Canais', n: 'Canal 124' }, false], [{ t: 'movie', g: 'Filmes', n: 'Filme 24h' }, false],
].map(([i, want]) => [i.g + ' / ' + i.n, loopCh(i) === want]));
for (const [n, good] of det) ok(good, 'classificação: ' + n);

console.log('\n2) Sanidade: vídeo HLS real toca no app (base para os testes abaixo)');
reset(); await openCh('Canal Normal'); await playing(1);
ok(true, 'canal comum toca de verdade (currentTime avançou)');
ok((await banner()).hidden, 'sem aviso na tela enquanto o canal toca bem');
await closeP();

console.log('\n3) Canal 24 h com servidor lento para começar (manifesto leva 20 s)');
reset(); ch.normal.delay = 20000; ch.loop.delay = 20000;
await openCh('Canal Normal'); await sleep(18000);
info('canal comum, mesmo servidor lento: ' + ch.normal.manifest + ' pedidos do manifesto em 18 s (esperado >1: ele desiste e repete)');
await closeP(); await sleep(500);
await openCh('Chaves 24h'); await sleep(9000);
const w = await banner();
ok(!w.hidden && w.t === 'Preparando o canal…', 'aviso neutro "Preparando o canal…" aparece enquanto espera (não finge erro)');
ok(await p.evaluate(() => SL === true), 'canal 24 h usa o perfil de espera maior');
await sleep(6000);
ok(ch.loop.manifest === 1, 'canal 24 h espera na MESMA conexão: 1 só pedido, sem reiniciar o servidor (pedidos: ' + ch.loop.manifest + ')');
await playing(0.5);
ok(true, 'toca assim que o servidor responde (depois de ~20 s)');
await sleep(400);
ok((await banner()).hidden, 'o aviso some sozinho quando a imagem começa');
await closeP();

console.log('\n3b) Trocar de canal (zapping) do comum para o 24 h, sem fechar o player');
reset(); await openCh('Canal Normal'); await playing(1);
ch.loop.delay = 20000; await openCh('Chaves 24h'); await sleep(17000);
ok(await p.evaluate(() => SL === true && hSL === true), 'ao trocar para canal 24 h o leitor é recriado com o perfil lento (não reaproveita o do canal comum)');
ok(ch.loop.manifest === 1, 'e espera os 20 s numa única conexão (pedidos: ' + ch.loop.manifest + ')');
await playing(0.5); await closeP();

console.log('\n4) Canal fora do ar: nunca desiste e volta sozinho');
reset(); ch.normal.down = true; await p.evaluate(() => { window.__rtMs = 500; window.__pml.length = 0; });
await openCh('Canal Normal'); await sleep(9000);
const d = await banner(); const n1 = ch.normal.manifest;
ok(!d.hidden && d.t === 'Canal indisponível' && /tentativa/.test(d.s), 'mostra "Canal indisponível" com o número da tentativa (' + d.s + ')');
await sleep(7000);
ok(ch.normal.manifest > n1 && await p.evaluate(() => !dead), 'continua tentando depois de vários erros (' + n1 + ' → ' + ch.normal.manifest + ' pedidos) e não desiste');
ok(await p.evaluate(() => !document.querySelector('#sp').hidden), 'bolinha de carregamento continua girando (o app está tentando)');
ch.normal.down = false;
await playing(0.5);
ok(true, 'servidor voltou: o canal retoma sozinho, sem o usuário fazer nada');
await sleep(400);
await sleep(400);
ok((await banner()).hidden && await p.evaluate(() => rtT === 0), 'aviso some e nenhuma nova tentativa fica pendente');
await closeP();

console.log('\n5) Fim da transmissão (loop / playlist que acaba): o canal reabre sozinho');
reset(); await p.evaluate(() => { window.__rtMs = 1500; window.__pml.length = 0; });
await openCh('Chaves 24h'); await playing(1);
const m0 = ch.loop.manifest;
await p.waitForFunction(() => window.__pml.some((t) => /A transmissão terminou/.test(t)), null, { timeout: 30000, polling: 250 });
ok(true, 'ao terminar a transmissão avisa "Reabrindo o canal…" (antes ficava parado para sempre)');
await playing(0.5, 6);
ok(ch.loop.manifest > m0, 'reabriu o canal e voltou a tocar do início (pedidos ' + m0 + ' → ' + ch.loop.manifest + ')');
await closeP();

console.log('\n6) Perda de sinal no meio da transmissão (sem fim de lista): avisa e retoma');
reset(); ch.normal.noend = true; await p.evaluate(() => { window.__rtMs = 1500; window.__pml.length = 0; });
await openCh('Canal Normal'); await playing(1);
await p.waitForFunction(() => window.__pml.some((t) => /^Canal indisponível \| Sem sinal/.test(t)), null, { timeout: 45000, polling: 250 });
ok(true, 'sinal parou: aparece "Canal indisponível — Sem sinal. Tentando recuperar…"');
ch.normal.noend = false; /* o canal voltou a ter lista completa */
await playing(0.5, 7);
ok(true, 'o canal volta a tocar sozinho depois que o sinal retorna');
await sleep(500);
ok((await banner()).hidden, 'aviso some depois que volta');
await closeP();

console.log('\n7) Informações do canal registram o perfil');
await openCh('Chaves 24h'); await sleep(800);
await p.evaluate(() => infoSheet()); await sleep(400);
ok((await p.textContent('#ifx')).includes('Perfil: 24 h / adulto'), 'tela "Informações do canal" mostra o perfil usado');

await b.close(); iptv.close(); app.close(); fs.rmSync(MEDIA, { recursive: true, force: true });
console.log(errs.length ? '\nERROS:\n' + errs.join('\n') : '\nTUDO OK'); process.exit(errs.length ? 1 : 0);
