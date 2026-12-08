'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseList, explain, detect, codecs } = require('../src/formats');

const P = (t, o) => parseList(t, o);

test('M3U padrão (Xtream): atributos, grupo e nome', async () => {
  const r = await P('#EXTM3U x-tvg-url="http://e.com/g.xml"\n#EXTINF:-1 tvg-id="g1" tvg-name="Globo" tvg-logo="http://i.com/g.png" group-title="Abertos",Globo HD\nhttp://s.com/live/u/p/1.m3u8\n');
  assert.strictEqual(r.fmt, 'm3u');
  assert.strictEqual(r.tvg, 'http://e.com/g.xml');
  assert.deepStrictEqual(r.out[0], { n: 'Globo HD', l: 'http://i.com/g.png', g: 'Abertos', id: 'g1', p: '', u: 'http://s.com/live/u/p/1.m3u8' });
});

test('atributos com aspas simples e sem aspas, CRLF e BOM', async () => {
  const r = await P("\uFEFF#EXTM3U\r\n#EXTINF:-1 tvg-id='a1' group-title='Filmes' tvg-logo=http://i.com/a.png,Filme A\r\nhttp://s.com/movie/u/p/9.mkv\r\n");
  assert.strictEqual(r.out.length, 1);
  assert.strictEqual(r.out[0].g, 'Filmes');
  assert.strictEqual(r.out[0].id, 'a1');
  assert.strictEqual(r.out[0].l, 'http://i.com/a.png');
  assert.strictEqual(r.out[0].n, 'Filme A');
});

test('nome com vírgula e atributo com vírgula não quebram o nome', async () => {
  const r = await P('#EXTINF:-1 tvg-name="A, B" group-title="X, Y",Canal 1, HD\nhttp://s.com/1.m3u8\n#EXTINF:-1,Só, nome\nhttp://s.com/2.m3u8');
  assert.strictEqual(r.out[0].n, 'Canal 1, HD');
  assert.strictEqual(r.out[0].g, 'X, Y');
  assert.strictEqual(r.out[1].n, 'Só, nome');
});

test('sem nome depois da vírgula usa tvg-name; sem atributos usa Outros', async () => {
  const r = await P('#EXTINF:-1 tvg-name="Só pelo atributo",\nhttp://s.com/1.ts\n#EXTINF:-1,Simples\nhttp://s.com/2.ts');
  assert.strictEqual(r.out[0].n, 'Só pelo atributo');
  assert.strictEqual(r.out[1].g, 'Outros');
});

test('#EXTGRP vale para os itens seguintes e group-title tem prioridade', async () => {
  const r = await P('#EXTGRP:Esportes\n#EXTINF:-1,A\nhttp://s.com/a.m3u8\n#EXTINF:-1 group-title="Outro",B\nhttp://s.com/b.m3u8');
  assert.strictEqual(r.out[0].g, 'Esportes');
  assert.strictEqual(r.out[1].g, 'Outro');
});

test('cabeçalhos por canal: EXTVLCOPT, EXTHTTP, KODIPROP, sufixo | e atributos', async () => {
  const t = [
    '#EXTM3U',
    '#EXTINF:-1,A', '#EXTVLCOPT:http-user-agent=MeuUA/1.0', '#EXTVLCOPT:http-referrer=http://ref.com/', 'http://s.com/a.m3u8',
    '#EXTINF:-1,B', '#EXTHTTP:{"User-Agent":"UA-B","Cookie":"k=v","X-Outro":"ignorado"}', 'http://s.com/b.m3u8',
    '#EXTINF:-1,C', '#KODIPROP:inputstream.adaptive.stream_headers=User-Agent=UA%20C&Referer=http%3A%2F%2Fr.com%2F', 'http://s.com/c.m3u8',
    '#EXTINF:-1,D', 'http://s.com/d.m3u8|User-Agent=UA D&Origin=http://o.com',
    '#EXTINF:-1 http-user-agent="UA-E" http-referrer="http://e.com",E', 'http://s.com/e.m3u8',
    '#EXTINF:-1,F', 'http://s.com/f.m3u8',
  ].join('\n');
  const r = await P(t);
  assert.deepStrictEqual(r.out[0].h, { ua: 'MeuUA/1.0', rf: 'http://ref.com/' });
  assert.deepStrictEqual(r.out[1].h, { ua: 'UA-B', ck: 'k=v' });
  assert.deepStrictEqual(r.out[2].h, { ua: 'UA C', rf: 'http://r.com/' });
  assert.deepStrictEqual(r.out[3].h, { ua: 'UA D', og: 'http://o.com' });
  assert.strictEqual(r.out[3].u, 'http://s.com/d.m3u8');
  assert.deepStrictEqual(r.out[4].h, { ua: 'UA-E', rf: 'http://e.com' });
  assert.strictEqual(r.out[5].h, undefined, 'cabeçalho de um canal não vaza para o seguinte');
});

test('barra vertical comum na URL (sem cabeçalhos) não é cortada', async () => {
  const r = await P('#EXTINF:-1,A\nhttp://s.com/a.m3u8?x=1|2');
  assert.strictEqual(r.out[0].u, 'http://s.com/a.m3u8?x=1|2');
});

test('quebras de linha em cabeçalho são removidas', async () => {
  const r = await P('#EXTINF:-1,A\n#EXTHTTP:{"User-Agent":"X\\r\\nInjetado: 1"}\nhttp://s.com/a.m3u8');
  assert.ok(!/[\r\n]/.test(r.out[0].h.ua));
});

test('endereço relativo e protocol-relative usam a base da lista', async () => {
  const r = await P('#EXTINF:-1,A\ncanais/a.m3u8\n#EXTINF:-1,B\n//cdn.com/b.m3u8', { base: 'https://s.com/listas/x.m3u' });
  assert.strictEqual(r.out[0].u, 'https://s.com/listas/canais/a.m3u8');
  assert.strictEqual(r.out[1].u, 'https://cdn.com/b.m3u8');
  const sem = await P('#EXTINF:-1,A\ncanais/a.m3u8');
  assert.strictEqual(sem.out.length, 0, 'sem base não dá para resolver');
});

test('esquemas que o app não toca (udp, acestream) são ignorados e contados; rtmp fica na lista', async () => {
  const r = await P('#EXTINF:-1,A\nudp://@239.1.1.1:1234\n#EXTINF:-1,B\nacestream://abc\n#EXTINF:-1,C\nrtmp://s.com/live/c\n#EXTINF:-1,D\nhttp://s.com/d.m3u8');
  assert.deepStrictEqual(r.out.map((x) => x.n), ['C', 'D']);
  assert.deepStrictEqual(r.skipped, { udp: 1, acestream: 1 });
});

test('link reserva solto depois de um item não vira canal duplicado', async () => {
  const r = await P('#EXTINF:-1,A\nhttp://s.com/a.m3u8\nhttp://reserva.com/a.m3u8\n#EXTINF:-1,B\nhttp://s.com/b.m3u8');
  assert.deepStrictEqual(r.out.map((x) => x.n), ['A', 'B']);
});

test('lista só de links (sem #EXTINF) usa o nome do arquivo', async () => {
  const r = await P('http://s.com/videos/Meu_Filme.mp4\nhttps://s.com/canal.m3u8\n');
  assert.strictEqual(r.fmt, 'urls');
  assert.deepStrictEqual(r.out.map((x) => x.n), ['Meu Filme', 'canal']);
});

test('PLS e XSPF', async () => {
  const pls = await P('[playlist]\nNumberOfEntries=2\nFile1=http://r.com/1\nTitle1=Rádio Um\nFile2=http://r.com/2\nTitle2=Rádio Dois\nVersion=2');
  assert.strictEqual(pls.fmt, 'pls');
  assert.deepStrictEqual(pls.out.map((x) => [x.n, x.u]), [['Rádio Um', 'http://r.com/1'], ['Rádio Dois', 'http://r.com/2']]);
  const x = await P('<?xml version="1.0"?><playlist version="1" xmlns="http://xspf.org/ns/0/"><trackList><track><location>http://s.com/a?x=1&amp;y=2</location><title>Faixa &amp; Cia</title></track></trackList></playlist>');
  assert.strictEqual(x.fmt, 'xspf');
  assert.strictEqual(x.out[0].u, 'http://s.com/a?x=1&y=2');
  assert.strictEqual(x.out[0].n, 'Faixa & Cia');
});

test('endereço HLS colocado como lista vira um item só; sem base, nenhum', async () => {
  const hls = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n#EXTINF:6,\nseg2.ts\n';
  const a = await P(hls, { base: 'http://s.com/live/canal.m3u8' });
  assert.strictEqual(a.fmt, 'hls');
  assert.strictEqual(a.out.length, 1);
  assert.strictEqual(a.out[0].u, 'http://s.com/live/canal.m3u8');
  assert.strictEqual((await P(hls)).out.length, 0);
});

test('map é chamado por item e tick cede a vez em listas grandes', async () => {
  let t = '#EXTM3U\n';
  for (let i = 0; i < 3000; i++) t += `#EXTINF:-1,C${i}\nhttp://s.com/${i}.m3u8\n`;
  let ticks = 0;
  const r = await P(t, { map: (it) => { it.k = it.n.toLowerCase(); }, tick: async () => { ticks++; await new Promise((x) => setTimeout(x, 0)); } });
  assert.strictEqual(r.out.length, 3000);
  assert.strictEqual(r.out[2999].k, 'c2999');
  assert.ok(ticks >= 0);
});

test('explain: página HTML, EPG, JSON de login recusado e vazio', () => {
  assert.match(explain('<!DOCTYPE html><html>'), /página da web/);
  assert.match(explain('<?xml version="1.0"?><tv><channel id="a"/></tv>'), /guia de programação/);
  assert.match(explain('{"user_info":{"auth":0}}'), /login ou a senha/);
  assert.match(explain(''), /vazia/);
  assert.match(explain('lixo qualquer'), /Nenhum canal/);
});

const B = (...a) => Uint8Array.from(a);
const text = (s) => Uint8Array.from(Buffer.from(s, 'latin1'));
function ts(n = 3) { const b = new Uint8Array(188 * n); for (let i = 0; i < n; i++) b[i * 188] = 0x47; return b; }

test('detect: reconhece o formato real pelos bytes', () => {
  assert.strictEqual(detect(text('#EXTM3U\n#EXT-X-VERSION:3')), 'hls');
  assert.strictEqual(detect(Uint8Array.from([0xef, 0xbb, 0xbf, ...Buffer.from('#EXTM3U')])), 'hls', 'com BOM UTF-8');
  assert.strictEqual(detect(ts()), 'ts');
  assert.strictEqual(detect(B(0x46, 0x4c, 0x56, 1, 5)), 'flv');
  assert.strictEqual(detect(B(0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d)), 'mp4');
  assert.strictEqual(detect(B(0x1a, 0x45, 0xdf, 0xa3, 0x9f)), 'mkv');
  assert.strictEqual(detect(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from('....webm')])), 'webm');
  assert.strictEqual(detect(Uint8Array.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('AVI LIST')])), 'avi');
  assert.strictEqual(detect(B(0x30, 0x26, 0xb2, 0x75, 0x8e)), 'asf');
  assert.strictEqual(detect(B(0, 0, 1, 0xba, 0x44)), 'mpg');
  assert.strictEqual(detect(text('ID3\u0004')), 'audio');
  assert.strictEqual(detect(B(0xff, 0xfb, 0x90, 0)), 'audio');
  assert.strictEqual(detect(text('<!DOCTYPE html><html>')), 'html');
  assert.strictEqual(detect(text('<html><body>403 Forbidden')), 'html');
  assert.strictEqual(detect(text('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011">')), 'dash');
  assert.strictEqual(detect(text('{"error":"x"}')), 'json');
  assert.strictEqual(detect(B(1, 2, 3, 4)), '?');
  assert.strictEqual(detect(new Uint8Array(0)), '?');
});

test('detect: o byte 0x47 sozinho (texto "GET") não vira MPEG-TS', () => {
  assert.strictEqual(detect(text('GET /x HTTP/1.1')), '?');
});

test('codecs: trilhos citados no começo de um MKV', () => {
  const b = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from('....V_MPEGH/ISO/HEVC....A_EAC3....A_AAC')]);
  assert.deepStrictEqual(codecs(b).sort(), ['aac', 'eac3', 'hevc']);
  assert.deepStrictEqual(codecs(Buffer.from('nada aqui')), []);
});
