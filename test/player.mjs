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
const ff2 = ff.status === 0 ? spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '8', '-c:v', 'libvpx-vp9', '-b:v', '150k', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-b:a', '48k', 'file.mp4'], { cwd: MEDIA }) : ff;
if (ff.error || ff.status !== 0 || ff2.status !== 0) { console.log('Não consegui gerar o vídeo de teste (ffmpeg com libvpx-vp9 e libopus é necessário).', ff.error || String(ff.stderr)); process.exit(2); }

/* ---------- servidor IPTV falso: cada canal tem um "estado" que o teste muda ---------- */
const mk = () => ({ delay: 0, down: false, noend: false, manifest: 0, seg: 0 });
const ch = { normal: mk(), loop: mk(), file: mk() };
const reset = () => { for (const c of Object.values(ch)) Object.assign(c, mk()); };
const iptv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const port = iptv.address().port;
  if (u.pathname === '/list.m3u') {
    res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' });
    return res.end(`#EXTM3U\n#EXTINF:-1 group-title="Abertos",Canal Normal\nhttp://127.0.0.1:${port}/ch/normal/index.m3u8\n#EXTINF:-1 group-title="CANAIS 24 HORAS",Chaves 24h\nhttp://127.0.0.1:${port}/ch/loop/index.m3u8\n#EXTINF:-1 group-title="CANAIS 24 HORAS",Filme Loop\nhttp://127.0.0.1:${port}/live/u/p/9.mp4\n#EXTINF:-1 group-title="CANAIS 24 HORAS",Desenho 24h\nhttp://127.0.0.1:${port}/live/u/p/5.m3u8\n#EXTINF:-1 group-title="Abertos",Globo Xtream\nhttp://127.0.0.1:${port}/live/u/p/6.m3u8\n`);
  }
  if (u.pathname === '/live/u/p/9.mp4') {
    ch.file.manifest++;
    const body = fs.readFileSync(path.join(MEDIA, 'file.mp4'));
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': body.length });
    return res.end(body);
  }
  const x = u.pathname.match(/^\/live\/u\/p\/(6\.m3u8|init\.mp4|seg\d+\.m4s)$/); /* canal comum no estilo Xtream: o mesmo HLS real */
  if (x) {
    const f = x[1] === '6.m3u8' ? 'index.m3u8' : x[1], body = fs.readFileSync(path.join(MEDIA, f));
    res.writeHead(200, { 'Content-Type': f.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4', 'Content-Length': body.length }); return res.end(body);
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
  if (pl && c.delay) { const d = c.delay; c.delay = 0; setTimeout(send, d); } /* servidor 'esquentando': só o 1º pedido demora; depois a fila já está montada */
  else send();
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
  window.mpegts = { isSupported: () => true, Events: { ERROR: 'error', MEDIA_INFO: 'mi' }, createPlayer: ({ url }, cfg) => { window.__tsurl = url; window.__tscfg = cfg; return { attachMediaElement() {}, on() {}, load() {}, play() { return Promise.resolve(); }, destroy() {} }; } };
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

console.log('\n3) Canal 24 h com servidor que demora no 1º pedido (20 s): abre rápido, sem esperar tudo isso');
reset(); ch.loop.delay = 20000;
const t0 = Date.now(); await openCh('Chaves 24h'); await sleep(8000);
const w = await banner();
ok(w.hidden || !/Preparando|Abrindo|24 horas/.test(w.t + w.s), 'enquanto abre, NÃO aparece mensagem de "canal 24 horas demora para abrir"');
await playing(0.5);
const dt = Math.round((Date.now() - t0) / 1000);
ok(dt <= 20, 'abriu em ' + dt + ' s, sem esperar os 20 s do 1º pedido (desiste cedo do pedido parado e repete)');
await sleep(400);
ok((await banner()).hidden, 'o aviso some sozinho quando a imagem começa');
await closeP();

console.log('\n3b) Trocar de canal (zapping) do comum para o 24 h, sem fechar o player');
reset(); await openCh('Canal Normal'); await playing(1);
ch.loop.delay = 20000; await openCh('Chaves 24h');
ok(await p.evaluate(() => SL === true && hSL === true), 'ao trocar para canal 24 h o leitor é recriado com o perfil 24 h (não reaproveita o do canal comum)');
await playing(0.5); await closeP();

console.log('\n3c) Canal 24 h servido como ARQUIVO contínuo (.mp4): antes dava "formato não suportado"');
reset(); await p.evaluate(() => { window.__rtMs = 800; window.__pml.length = 0; });
ok(await p.evaluate(() => S.by.tv.some((i) => i.n === 'Filme Loop')), 'o item .mp4 em categoria 24 h aparece em Canais (e não em Filmes)');
const t1 = Date.now(); await openCh('Filme Loop'); await playing(1);
ok(true, 'toca direto, sem leitor HLS/TS, em ' + Math.round((Date.now() - t1) / 1000) + ' s');
ok(await p.evaluate(() => !hls && !mp && viaNat), 'usou o leitor nativo do navegador');
await p.waitForFunction(() => window.__pml.some((t) => /A transmissão terminou/.test(t)), null, { timeout: 25000, polling: 250 });
await playing(0.5, 5);
ok(true, 'quando o arquivo acaba, reabre e toca de novo (o servidor segue para o próximo)');
await closeP();

console.log('\n3d) Teste do endereço (diagnóstico)');
await openCh('Filme Loop'); await playing(0.5); await p.evaluate(() => infoSheet()); await sleep(300);
await p.click('#ifp'); await p.waitForFunction(() => /Teste do endereço:/.test(document.querySelector('#ifx').textContent), null, { timeout: 15000 });
const pr = await p.textContent('#ifx');
ok(/HTTP 200/.test(pr) && /formato: MP4/.test(pr), 'mostra HTTP 200 e reconhece o formato MP4');
await p.keyboard.press('Escape'); await closeP();

console.log('\n3e) Ordem dos formatos (.ts abre direto; .m3u8 espera o servidor gerar trechos)');
const ord = await p.evaluate(() => { const u = 'http://h/live/u/p/7.m3u8'; localStorage.removeItem('asc_fu'); localStorage.removeItem('asc_fm');
  SL = false; const comum = cands(u).map((x) => x.split('.').pop()); SL = true; const l24 = cands(u).map((x) => x.split('.').pop());
  localStorage.asc_fm = JSON.stringify({ 'h': 'm3u8' }); const l24host = cands(u).map((x) => x.split('.').pop());
  localStorage.asc_fu = JSON.stringify({ 'http://h/live/u/p/7': 'm3u8' }); const l24canal = cands(u).map((x) => x.split('.').pop());
  SL = false; localStorage.removeItem('asc_fu'); localStorage.removeItem('asc_fm'); return { comum, l24, l24host, l24canal }; });
ok(ord.comum[0] === 'm3u8', 'canal comum: continua tentando .m3u8 primeiro (sem mudança)');
ok(ord.l24[0] === 'ts', 'canal 24 h / adulto: tenta .ts primeiro');
ok(ord.l24host[0] === 'ts', 'memória por servidor de canais comuns não atrapalha os 24 h');
ok(ord.l24canal[0] === 'm3u8', 'se o .ts falhou NAQUELE canal, o app lembra e usa .m3u8 primeiro');
reset(); await p.evaluate(() => { delete window.__tsurl; });
const t2 = Date.now(); await openCh('Desenho 24h'); await p.waitForFunction(() => !!window.__tsurl, null, { timeout: 8000 });
ok(/\/live\/u\/p\/5\.ts/.test(await p.evaluate(() => decodeURIComponent(window.__tsurl))), 'canal 24 h Xtream abriu pelo .ts em ' + (Date.now() - t2) + ' ms, sem esperar o .m3u8');
ok(await p.evaluate(() => window.__tscfg.stashInitialSize >= 262144), 'leitor .ts dos 24 h usa estoque inicial maior (menos engasgo)');
ok((await banner()).hidden, 'sem mensagem na tela enquanto abre');
await closeP(); await p.evaluate(() => { delete window.__tsurl; });
await openCh('Globo Xtream'); await playing(1);
ok(!(await p.evaluate(() => window.__tsurl)), 'canal comum Xtream continua abrindo pelo .m3u8 e toca (não passou pelo .ts)');
await closeP();

console.log('\n3f) Estabilizador de sinal (menos travadas)');
const br = await p.evaluate(() => ({ cheio: bufRate(10, 4, true), ok: bufRate(5, 4, true), baixo: bufRate(3, 4, true), critico: bufRate(1, 4, true), atraso: bufRate(20, 4, true), hlsAlto: bufRate(20, 4, false) }));
ok(br.cheio === 1 && br.ok === 1 && br.baixo === 0.97 && br.critico === 0.92, 'regra de velocidade: estoque ok → 1,00x; abaixo do alvo → 0,97x; muito baixo → 0,92x');
ok(br.atraso === 1.05 && br.hlsAlto === 1, 'atraso acumulado no .ts → 1,05x; no HLS nunca acelera (mantém o estoque grande)');
reset(); await openCh('Chaves 24h'); await playing(1);
await sleep(1500);
ok(await p.evaluate(() => V.playbackRate === 1), 'com estoque saudável, a velocidade fica em 1,00x');
await p.evaluate(() => { TB = 100; }); await sleep(2200);
ok(await p.evaluate(() => V.playbackRate === 0.92), 'estoque abaixo do alvo: o player desacelera para 0,92x em vez de deixar esvaziar e congelar');
await p.evaluate(() => { TB = 1; }); await sleep(2200); /* o vídeo de teste tem só 10 s: alvo baixo para o estoque restante já bastar */
ok(await p.evaluate(() => V.playbackRate === 1), 'estoque recuperado: volta a 1,00x sozinho');
await p.evaluate(() => { LS.asc_stab = '0'; TB = 100; }); await sleep(2200);
ok(await p.evaluate(() => V.playbackRate === 1), 'com o estabilizador desligado em Ajustes, a velocidade nunca muda');
await p.evaluate(() => { LS.removeItem('asc_stab'); TB = 4; });
await closeP();
ok(await p.evaluate(() => V.playbackRate === 1), 'ao fechar o canal a velocidade volta a 1,00x');
/* paradas repetidas: sobe o alvo e troca de formato uma vez (.ts -> .m3u8) e lembra */
reset(); await p.evaluate(() => { localStorage.removeItem('asc_fu'); localStorage.removeItem('asc_fm'); delete window.__tsurl; });
await openCh('Desenho 24h'); await p.waitForFunction(() => !!window.__tsurl, null, { timeout: 8000 });
const sw = await p.evaluate(() => { started = true; const t0 = 1e12, r = [1, 2, 3, 4].map((i) => stallNote(t0 + i * 4000)); return { r, TB, ci, fu: localStorage.asc_fu || '' }; });
ok(sw.TB >= 8, 'cada parada sobe o estoque-alvo (4 → ' + sw.TB + ' s)');
ok(sw.r.join() === 'false,false,false,true' && sw.ci === 1, 'na 4ª parada em 90 s troca de .ts para .m3u8 (uma única vez)');
ok(/"http:\/\/127\.0\.0\.1:\d+\/live\/u\/p\/5":"m3u8"/.test(sw.fu), 'e lembra: esse canal passa a abrir pelo .m3u8 nas próximas vezes');
const dedupe = await p.evaluate(() => { SA = []; const t0 = 2e12; return [stallNote(t0), stallNote(t0 + 500), stallNote(t0 + 1000)].join(); });
ok(dedupe === 'false,false,false' && await p.evaluate(() => SA.length === 1), 'várias "esperas" no mesmo engasgo contam como uma parada só');
await closeP(); await p.evaluate(() => { localStorage.removeItem('asc_fu'); });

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
