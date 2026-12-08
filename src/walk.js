/* Animação de carregamento (passinhos): roda enquanto a tela #boot está aberta (abrir o app, trocar de lista)
   e para sozinha quando o app abre. As cores do desenho seguem a cor de destaque do app (--a1). */
(function () {
  'use strict';
  var box = document.getElementById('walk'), boot = document.getElementById('boot');
  if (!box || !boot || !window.lottie) return;
  var anim = null, base = null, want = false;

  function accent() {
    var v = '';
    try { v = getComputedStyle(document.documentElement).getPropertyValue('--a1').trim(); } catch (e) { /* sem estilo */ }
    var m = /^#([0-9a-f]{6})$/i.exec(v);
    if (!m) return [0.788, 0.647, 0.416]; /* champanhe, a cor padrão */
    var n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  /* o azul do desenho original vira a cor do app; o branco continua branco */
  function recolor(o, rgb) {
    if (Array.isArray(o)) { for (var i = 0; i < o.length; i++) recolor(o[i], rgb); return; }
    if (!o || typeof o !== 'object') return;
    if ((o.ty === 'fl' || o.ty === 'st') && o.c && o.c.a === 0 && Array.isArray(o.c.k) &&
        Math.abs(o.c.k[0] - 0.137) < 0.02 && Math.abs(o.c.k[1] - 0.475) < 0.02 && Math.abs(o.c.k[2] - 0.949) < 0.02) {
      o.c.k = [rgb[0], rgb[1], rgb[2], 1];
    }
    /* o nome (texto) também: a cor da letra fica em "fc" */
    if (Array.isArray(o.fc) && Math.abs(o.fc[0] - 0.137) < 0.02 && Math.abs(o.fc[1] - 0.475) < 0.02 && Math.abs(o.fc[2] - 0.949) < 0.02) {
      o.fc = [rgb[0], rgb[1], rgb[2]];
    }
    for (var k in o) if (o[k] && typeof o[k] === 'object') recolor(o[k], rgb);
  }
  function play(data) {
    if (anim || !want || boot.hidden) return;
    var d = JSON.parse(JSON.stringify(data));
    recolor(d, accent());
    anim = lottie.loadAnimation({ container: box, renderer: 'svg', loop: true, autoplay: true, animationData: d, rendererSettings: { preserveAspectRatio: 'xMidYMid meet' } });
    boot.classList.add('wk');
  }
  function start() {
    want = true;
    if (base) return play(base);
    fetch('anim/walk.json').then(function (r) { return r.json(); }).then(function (j) { base = j; play(j); }).catch(function () { /* sem animação: fica a bolinha de sempre */ });
  }
  function stop() {
    want = false;
    if (anim) { try { anim.destroy(); } catch (e) { /* já fechou */ } anim = null; }
    boot.classList.remove('wk');
  }
  new MutationObserver(function () { if (boot.hidden) stop(); else start(); }).observe(boot, { attributes: true, attributeFilter: ['hidden'] });
  if (!boot.hidden) start();
})();
