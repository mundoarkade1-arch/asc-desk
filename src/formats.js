'use strict';
/* Formatos do ASC DESK. Sem dependências: roda no app (window.ASCFmt) e nos testes (require).
   1) parseList: lê listas M3U/M3U8 (atributos com aspas duplas, simples ou sem aspas), PLS, XSPF e lista de links soltos,
      e entende cabeçalhos por canal (#EXTVLCOPT, #EXTHTTP, #KODIPROP, "url|User-Agent=...").
   2) detect/codecs: descobrem o formato REAL de um endereço olhando os primeiros bytes (listas costumam errar a extensão). */
(function (root) {
  const now = () => (typeof performance !== 'undefined' ? performance : Date).now();
  const CTRL = /[\u0000-\u001f\u007f]/g;

  /* ---------- Cabeçalhos por canal: ua = User-Agent, rf = Referer, og = Origin, ck = Cookie ---------- */
  const HK = {
    'user-agent': 'ua', 'http-user-agent': 'ua', useragent: 'ua',
    referer: 'rf', referrer: 'rf', 'http-referrer': 'rf', 'http-referer': 'rf',
    origin: 'og', 'http-origin': 'og', cookie: 'ck', 'http-cookie': 'ck',
  };
  function hset(h, k, v) {
    const key = HK[String(k || '').trim().toLowerCase()];
    v = String(v == null ? '' : v).replace(CTRL, '').trim();
    if (key && v) h[key] = v.slice(0, 512);
  }
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  /* "User-Agent=X&Referer=Y" (Kodi e sufixo "|") */
  function pairs(str, h) {
    let hit = 0;
    for (const p of String(str).split('&')) {
      const i = p.indexOf('=');
      if (i > 0 && HK[p.slice(0, i).trim().toLowerCase()]) { hset(h, p.slice(0, i), dec(p.slice(i + 1))); hit++; }
    }
    return hit;
  }

  /* ---------- Linha #EXTINF ---------- */
  const AK = {
    'tvg-logo': 'l', logo: 'l', 'tvg-logo-small': 'l', icon: 'l',
    'group-title': 'g', 'tvg-group': 'g', group: 'g',
    'tvg-id': 'id', 'channel-id': 'id', 'tvg-name': 'tn',
    'tvg-plot': 'p', plot: 'p2', 'tvg-description': 'p3', description: 'p4',
  };
  const AR = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s",]+))/g;
  /* O nome vem depois da primeira vírgula FORA das aspas (nome com vírgula e atributo com vírgula não quebram) */
  function extinf(ln) {
    let q = 0, prev = '', c = -1;
    for (let k = 7; k < ln.length; k++) {
      const ch = ln[k];
      if (q) { if (ch === q) q = 0; } else if ((ch === '"' || ch === "'") && prev === '=') q = ch; else if (ch === ',') { c = k; break; }
      if (ch !== ' ') prev = ch;
    }
    const head = c >= 0 ? ln.slice(7, c) : ln.slice(7), a = {}, h = {};
    let m;
    AR.lastIndex = 0;
    while ((m = AR.exec(head))) {
      const key = m[1].toLowerCase(), v = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4], f = AK[key];
      if (f) { if (!a[f]) a[f] = v; } else if (HK[key]) hset(h, key, v);
    }
    return { n: (c >= 0 ? ln.slice(c + 1).trim() : '') || a.tn || '', a, h };
  }

  const sl = (x) => (/^https?:\/\//i.test(x) ? x : '');
  const nameOf = (u) => {
    try {
      const x = new URL(u);
      const s = dec(x.pathname.split('/').filter(Boolean).pop() || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_.+]+/g, ' ').trim();
      return s || x.hostname;
    } catch { return String(u).slice(0, 40); }
  };
  const OKS = /^(https?|rtmps?|rtmpe|rtsps?)$/;
  /* Endereço aceito pelo app: http(s) (e rtmp/rtsp, que ficam na lista mas avisam que não tocam). Relativo vira absoluto pela base. */
  function fixUrl(u, base, skipped) {
    const sc = /^([a-z][a-z0-9+.-]*):\/\//i.exec(u);
    if (sc) {
      const s = sc[1].toLowerCase();
      if (OKS.test(s)) return u;
      skipped[s] = (skipped[s] || 0) + 1;
      return '';
    }
    if (u.startsWith('//')) return (/^https:/i.test(base) ? 'https:' : 'http:') + u;
    if (/^https?:\/\//i.test(base) && /^\S+$/.test(u) && !/^[a-z]:[\\/]/i.test(u)) { try { return new URL(u, base).href; } catch { return ''; } }
    return '';
  }

  const ent = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');

  function finish(list, o, fmt, skipped, tvg) {
    const out = [];
    for (const x of list) { if (o.map) o.map(x); out.push(x); }
    return { out, tvg: tvg || '', fmt, skipped };
  }
  const blank = (n, u, g, l) => ({ n: n || nameOf(u), l: sl(l || ''), g: g || 'Outros', id: '', p: '', u });

  async function pls(text, o) {
    const f = {}, t = {}, skipped = {};
    for (const raw of text.split(/\r?\n/)) {
      const m = /^(File|Title)(\d+)\s*=\s*(.*)$/i.exec(raw.trim());
      if (m) (m[1].toLowerCase() === 'file' ? f : t)[+m[2]] = m[3].trim();
    }
    const list = [];
    for (const k of Object.keys(f).map(Number).sort((a, b) => a - b)) {
      const u = fixUrl(f[k], o.base || '', skipped);
      if (u) list.push(blank(t[k], u));
    }
    return finish(list, o, 'pls', skipped);
  }
  async function xspf(text, o) {
    const skipped = {}, list = [], rx = /<track>([\s\S]*?)<\/track>/gi, tag = (s, n) => { const m = new RegExp('<' + n + '>([\\s\\S]*?)</' + n + '>', 'i').exec(s); return m ? ent(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')).trim() : ''; };
    let m, cnt = 0, yT = now();
    while ((m = rx.exec(text))) {
      const u = fixUrl(tag(m[1], 'location'), o.base || '', skipped);
      if (u) list.push(blank(tag(m[1], 'title'), u, tag(m[1], 'album'), tag(m[1], 'image')));
      if (o.tick && (++cnt & 511) === 0 && now() - yT > 10) { await o.tick(); yT = now(); }
    }
    return finish(list, o, 'xspf', skipped);
  }

  /* ---------- Lista principal ---------- */
  async function parseList(text, o) {
    o = o || {};
    text = String(text || '');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const base = o.base || '', head = text.slice(0, 8192).trimStart();
    if (/^\[playlist\]/i.test(head)) return pls(text, o);
    if (/^<\?xml|^<playlist[\s>]/i.test(head) && /<playlist[\s>]/i.test(head)) return xspf(text, o);
    /* Endereço de UMA transmissão HLS colocado como se fosse lista: vira um único item */
    if (/#EXT-X-(TARGETDURATION|STREAM-INF)/.test(head)) return finish(/^https?:\/\//i.test(base) ? [blank('', base)] : [], o, 'hls', {}, '');

    const hasExt = /#EXTINF/i.test(text), skipped = {}, out = [], L = text.length;
    const tvg = (text.slice(0, 3000).match(/(?:url-tvg|x-tvg-url|tvg-url)\s*=\s*["']?([^"',\s]+)/i) || [])[1] || '';
    let cur = null, grp = '', ph = {}, pos = 0, cnt = 0, yT = now();
    while (pos < L) {
      let e = text.indexOf('\n', pos);
      if (e < 0) e = L;
      const ln = text.slice(pos, e).trim();
      pos = e + 1;
      if (o.tick && (++cnt & 511) === 0 && now() - yT > 10) { await o.tick(); yT = now(); }
      if (!ln) continue;
      if (ln.charCodeAt(0) === 35) { /* # */
        if (ln.startsWith('#EXTINF') || /^#extinf/i.test(ln)) { cur = extinf(ln); continue; }
        const i = ln.indexOf(':');
        if (i < 0) continue;
        const tag = ln.slice(0, i).toUpperCase(), val = ln.slice(i + 1).trim();
        if (tag === '#EXTGRP') grp = val;
        else if (tag === '#EXTVLCOPT') { const j = val.indexOf('='); if (j > 0) hset(ph, val.slice(0, j), val.slice(j + 1)); } else if (tag === '#EXTHTTP') {
          try { const j = JSON.parse(val); if (j && typeof j === 'object') for (const k of Object.keys(j)) hset(ph, k, j[k]); } catch { /* json inválido: ignora */ }
        } else if (tag === '#KODIPROP') {
          const j = val.indexOf('=');
          if (j > 0 && /headers$/i.test(val.slice(0, j))) pairs(val.slice(j + 1), ph);
        }
        continue;
      }
      if (!cur && hasExt) { ph = {}; continue; } /* link solto numa lista com #EXTINF (ex.: endereço reserva): ignora */
      let u = ln;
      const bar = u.indexOf('|'), h = Object.assign({}, cur && cur.h, ph);
      if (bar > 0 && pairs(u.slice(bar + 1), h)) u = u.slice(0, bar); /* Kodi: url|User-Agent=...&Referer=... */
      u = fixUrl(u, base, skipped);
      if (!u) { cur = null; ph = {}; continue; }
      const a = cur ? cur.a : {};
      const it = { n: (cur && cur.n) || nameOf(u), l: sl(a.l || ''), g: a.g || grp || 'Outros', id: a.id || '', p: a.p || a.p2 || a.p3 || a.p4 || '', u };
      if (Object.keys(h).length) it.h = h;
      if (o.map) o.map(it);
      out.push(it);
      cur = null; ph = {};
    }
    return { out, tvg, fmt: hasExt ? 'm3u' : 'urls', skipped };
  }

  /* Por que a lista veio vazia? Mensagem em português para quem digitou o link/login. */
  function explain(text) {
    const s = String(text || '').replace(/^\uFEFF/, '').trimStart().slice(0, 4000);
    if (!s) return 'A lista veio vazia.';
    if (/^<!doctype|^<html|<html[\s>]|^<head|^<body/i.test(s)) return 'O servidor devolveu uma página da web em vez de uma lista. Confira o link, o login e se a conta está ativa.';
    if (/^<\?xml|^<tv[\s>]/i.test(s) && /<tv[\s>]|<channel[\s>]|<programme/i.test(s)) return 'Isto é um guia de programação (EPG/XMLTV), não uma lista de canais. Coloque no campo do EPG.';
    if (s[0] === '{' || s[0] === '[') {
      if (/"auth"\s*:\s*0|"auth"\s*:\s*"0"/.test(s)) return 'O servidor recusou o login ou a senha.';
      if (/expired|disabled|banned/i.test(s)) return 'A conta parece vencida ou desativada no servidor.';
      return 'O servidor devolveu dados em JSON, não uma lista M3U.';
    }
    return 'Nenhum canal encontrado. Aceito M3U/M3U8, PLS, XSPF e lista de links (http/https).';
  }

  /* ---------- Formato real de um endereço, pelos primeiros bytes ---------- */
  const ascii = (b, s, n) => { let r = ''; for (let i = s; i < Math.min(b.length, s + n); i++) r += String.fromCharCode(b[i]); return r; };
  function detect(b) {
    b = b || new Uint8Array(0);
    const o = b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF ? 3 : 0, t = ascii(b, o, 64).replace(/^\s+/, '');
    if (/^#EXTM3U|^#EXT-X-/i.test(t)) return 'hls';
    if (b.length >= 189 && b[0] === 0x47 && b[188] === 0x47) return 'ts';
    if (b.length >= 197 && b[4] === 0x47 && b[196] === 0x47) return 'ts'; /* m2ts (pacotes de 192 bytes) */
    if (b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56 && b[3] === 1) return 'flv';
    if (/^(ftyp|moov|mdat|free|wide|skip|styp|pnot)$/.test(ascii(b, 4, 4))) return 'mp4';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return /webm/.test(ascii(b, 0, 64)) ? 'webm' : 'mkv';
    if (ascii(b, 0, 4) === 'RIFF') return ascii(b, 8, 4) === 'AVI ' ? 'avi' : 'audio';
    if (b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return 'asf';
    if (b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] === 0xba || b[3] === 0xb3)) return 'mpg';
    if (/^(ID3|OggS|fLaC|ADIF)/.test(t) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio';
    if (/^<mpd[\s>]/i.test(t) || /^<\?xml/i.test(t) && /<MPD[\s>]/.test(ascii(b, 0, 512))) return 'dash';
    if (/^<(!doctype|html|head|body|\?xml|[a-z])/i.test(t)) return 'html';
    if (t[0] === '{' || t[0] === '[') return 'json';
    return '?';
  }
  /* Codecs citados nos primeiros bytes (MKV: nomes dos trilhos; MP4: quando o índice vem no começo). Só para explicar a falha. */
  const CK = [
    ['hevc', /V_MPEGH\/ISO\/HEVC|hvc1|hev1/], ['avc', /V_MPEG4\/ISO\/AVC|avc1/], ['mpeg4', /V_MS\/VFW\/FOURCC|V_MPEG4\/ISO\/ASP|mp4v|XVID|DIVX|DX50/],
    ['vp9', /V_VP9|vp09/], ['av1', /V_AV1|av01/],
    ['eac3', /A_EAC3|ec-3/], ['ac3', /A_AC3|ac-3/], ['dts', /A_DTS|dtsc|dtsh|dtse|dtsl/], ['truehd', /A_TRUEHD|mlpa/],
    ['aac', /A_AAC|mp4a/], ['mp3', /A_MPEG\/L3/], ['opus', /A_OPUS/], ['vorbis', /A_VORBIS/],
  ];
  const LAB = { hevc: 'H.265/HEVC', avc: 'H.264', mpeg4: 'MPEG-4 (DivX/Xvid)', vp9: 'VP9', av1: 'AV1', ac3: 'AC3', eac3: 'E-AC3', dts: 'DTS', truehd: 'TrueHD', aac: 'AAC', mp3: 'MP3', opus: 'Opus', vorbis: 'Vorbis' };
  function codecs(b) {
    const s = ascii(b || new Uint8Array(0), 0, 262144), r = [];
    for (const [k, rx] of CK) if (rx.test(s)) r.push(k);
    return r;
  }

  const api = { parseList, explain, detect, codecs, label: (k) => LAB[k] || k, nameOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ASCFmt = api;
})(typeof window !== 'undefined' ? window : globalThis);
