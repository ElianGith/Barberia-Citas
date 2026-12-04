// Gráficas ligeras en SVG/HTML, sin dependencias.
// Paleta validada (light, superficie blanca): serie #a07c12 (contraste ≥3:1);
// rampa secuencial dorada para el mapa de calor (un solo tono, claro→oscuro).
const CH = {
  series: '#a07c12', seriesHover: '#5e4706', track: '#f3ead0',
  grid: '#efeae0', axis: '#8d8b92', text: '#111113', text2: '#6e6d73',
  ramp: ['#f6efd9', '#ead49a', '#d9b44a', '#b8901c', '#8a6a0e', '#5e4706'],
};

const SVGNS = 'http://www.w3.org/2000/svg';
const fmtN = (n) => Math.round(n).toLocaleString('es-MX');
const compact = (n) => (Math.abs(n) >= 10000 ? `${(n / 1000).toFixed(Math.abs(n) >= 100000 ? 0 : 1).replace(/\.0$/, '')}K` : fmtN(n));

function niceMax(v) {
  if (!(v > 0)) return 1;
  const e = 10 ** Math.floor(Math.log10(v));
  const m = v / e;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * e;
}

// ---------- Tooltip compartido ----------
const tip = document.createElement('div');
tip.className = 'ch-tip';
tip.setAttribute('role', 'status');
document.addEventListener('DOMContentLoaded', () => document.body.appendChild(tip));
function showTip(html, x, y) {
  tip.innerHTML = html; tip.style.display = 'block';
  const r = tip.getBoundingClientRect();
  let left = x - r.width / 2; let top = y - r.height - 12;
  left = Math.max(8, Math.min(innerWidth - r.width - 8, left));
  if (top < 8) top = y + 16;
  tip.style.left = `${left}px`; tip.style.top = `${top}px`;
}
const hideTip = () => { tip.style.display = 'none'; };
addEventListener('scroll', hideTip, { passive: true });

function bindTips(root) {
  root.querySelectorAll('[data-tip]').forEach((n) => {
    const on = (e) => {
      const r = n.getBoundingClientRect();
      const x = e?.clientX ?? r.left + r.width / 2;
      showTip(n.dataset.tip, x, r.top);
      n.classList.add('hot');
    };
    const off = () => { hideTip(); n.classList.remove('hot'); };
    n.addEventListener('pointerenter', on); n.addEventListener('pointermove', on);
    n.addEventListener('pointerleave', off); n.addEventListener('focus', () => on()); n.addEventListener('blur', off);
  });
}

function observe(el, draw) {
  el._ro?.disconnect();
  let w = 0;
  el._ro = new ResizeObserver(() => { if (el.clientWidth !== w) { w = el.clientWidth; draw(); } });
  el._ro.observe(el);
}

/** Columnas verticales (una serie). rows: [{label, value, tip, short}] */
function columnChart(el, rows, { height = 230, fmt = fmtN, mark } = {}) {
  const draw = () => {
    const W = Math.max(280, el.clientWidth); const H = height;
    const padL = 46; const padR = 6; const padT = 22; const padB = 26;
    const iw = W - padL - padR; const ih = H - padT - padB;
    const max = niceMax(Math.max(0, ...rows.map((r) => r.value)));
    const band = iw / Math.max(1, rows.length);
    const bw = Math.max(3, Math.min(24, band * 0.62));
    let s = `<svg width="${W}" height="${H}" role="img" aria-label="${el.dataset.label || ''}">`;
    for (let i = 0; i <= 4; i++) {
      const v = (max / 4) * i; const y = padT + ih - (v / max) * ih;
      s += `<line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" stroke="${i ? CH.grid : '#d9d3c7'}" stroke-width="1"/>`;
      s += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" class="ch-ax">${i === 0 ? '0' : compact(v)}</text>`;
    }
    const every = Math.ceil(rows.length / Math.max(1, Math.floor(iw / 46)));
    let maxI = -1; rows.forEach((r, i) => { if (r.value > 0 && (maxI < 0 || r.value >= rows[maxI].value)) maxI = i; });
    rows.forEach((r, i) => {
      const x = padL + i * band + (band - bw) / 2;
      const h = (r.value / max) * ih; const y = padT + ih - h;
      const rad = Math.min(4, h, bw / 2);
      const fill = i === mark ? CH.seriesHover : CH.series;
      if (h > 0) s += `<path class="ch-bar" data-i="${i}" d="M${x},${y + h}V${y + rad}Q${x},${y} ${x + rad},${y}H${x + bw - rad}Q${x + bw},${y} ${x + bw},${y + rad}V${y + h}Z" fill="${fill}"/>`;
      s += `<rect class="ch-hit" x="${padL + i * band}" y="${padT}" width="${band}" height="${ih}" fill="transparent" tabindex="0" data-tip="${r.tip}"/>`;
      if (i % every === 0) s += `<text x="${x + bw / 2}" y="${H - 8}" text-anchor="middle" class="ch-ax">${r.short ?? r.label}</text>`;
      if (i === maxI) s += `<text x="${x + bw / 2}" y="${y - 7}" text-anchor="middle" class="ch-val">${fmt(r.value)}</text>`;
    });
    el.innerHTML = `${s}</svg>`;
    el.querySelectorAll('.ch-hit').forEach((hit, i) => {
      const bar = el.querySelector(`.ch-bar[data-i="${i}"]`);
      if (!bar) return;
      hit.addEventListener('pointerenter', () => bar.setAttribute('fill', CH.seriesHover));
      hit.addEventListener('pointerleave', () => bar.setAttribute('fill', i === mark ? CH.seriesHover : CH.series));
    });
    bindTips(el);
  };
  observe(el, draw);
  draw();
}

/** Barras horizontales: rows [{label, value, display, sub, tip}] */
function hbarChart(el, rows, { fmt = fmtN } = {}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  el.innerHTML = `<div class="hb">${rows.map((r) => `
    <div class="hb-row" tabindex="0" data-tip="${r.tip || ''}">
      <div class="hb-l"><b>${r.label}</b>${r.sub ? `<small>${r.sub}</small>` : ''}</div>
      <div class="hb-track"><i style="width:${(r.value / max) * 100}%"></i></div>
      <div class="hb-v">${r.display ?? fmt(r.value)}</div>
    </div>`).join('')}</div>`;
  bindTips(el);
}

/** Mapa de calor día × hora. cells: [{wd, h, n}] */
function heatmap(el, cells, { days = [1, 2, 3, 4, 5, 6, 0], dayNames, from = 9, to = 20 } = {}) {
  const hours = []; for (let h = from; h <= to; h++) hours.push(h);
  const map = new Map(cells.map((c) => [`${c.wd}-${c.h}`, c.n]));
  const max = Math.max(1, ...cells.map((c) => c.n));
  const step = (n) => (n <= 0 ? -1 : Math.min(CH.ramp.length - 1, Math.floor((n / max) * CH.ramp.length - 1e-9)));
  const activeDays = days.filter((d) => hours.some((h) => map.get(`${d}-${h}`)));
  el.innerHTML = `<div class="hm" style="grid-template-columns:44px repeat(${hours.length}, minmax(0,1fr))">
    <span></span>${hours.map((h) => `<span class="hm-h">${h % 2 === 0 || hours.length < 9 ? `${h}h` : ''}</span>`).join('')}
    ${activeDays.map((d) => `<span class="hm-d">${dayNames[d]}</span>${hours.map((h) => {
      const n = map.get(`${d}-${h}`) || 0; const k = step(n);
      return `<i class="hm-c" tabindex="0" style="background:${k < 0 ? '#faf8f3' : CH.ramp[k]}" data-tip="<b>${dayNames[d]} ${String(h).padStart(2, '0')}:00</b><br>${n} cita${n === 1 ? '' : 's'}"></i>`;
    }).join('')}`).join('')}
  </div>
  <div class="hm-legend"><span>Menos</span>${CH.ramp.map((c) => `<i style="background:${c}"></i>`).join('')}<span>Más</span></div>`;
  bindTips(el);
}

/** Barra segmentada alta (un total dividido en partes). parts [{label, value, color, ink}] */
function segmented(el, parts) {
  const total = parts.reduce((s, p) => s + p.value, 0) || 1;
  el.innerHTML = `<div class="seg">${parts.filter((p) => p.value > 0).map((p) => {
    const pct = (p.value / total) * 100;
    return `<div class="seg-p" tabindex="0" style="flex:${p.value};background:${p.color};color:${p.ink}" data-tip="<b>${p.label}</b><br>${fmtN(p.value)} · ${pct.toFixed(0)}%">${pct >= 9 ? `${pct.toFixed(0)}%` : ''}</div>`;
  }).join('')}</div>
  <div class="legend">${parts.map((p) => `<span><i style="background:${p.color}"></i>${p.label} <b>${fmtN(p.value)}</b></span>`).join('')}</div>`;
  bindTips(el);
}

/** Línea mínima para tarjetas (sin ejes). */
function sparkline(values, { w = 120, h = 34, color = 'rgba(255,255,255,.35)', dot = '#c9a227' } = {}) {
  if (values.length < 2) return '';
  const max = Math.max(1, ...values); const min = Math.min(0, ...values);
  const pts = values.map((v, i) => [(i / (values.length - 1)) * (w - 6) + 3, h - 4 - ((v - min) / (max - min || 1)) * (h - 8)]);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
  const [lx, ly] = pts[pts.length - 1];
  return `<svg class="spark" width="${w}" height="${h}" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${lx}" cy="${ly}" r="4" fill="${dot}"/></svg>`;
}

/** Tabla accesible equivalente a una gráfica. cols [{h, k, num, fmt}] */
function dataTable(cols, rows) {
  return `<div class="tbl-wrap"><table class="tbl"><thead><tr>${cols.map((c) => `<th class="${c.num ? 'n' : ''}">${c.h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td class="${c.num ? 'n' : ''}">${c.fmt ? c.fmt(r[c.k], r) : r[c.k]}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

window.Charts = { columnChart, hbarChart, heatmap, segmented, sparkline, dataTable, compact, CH };
