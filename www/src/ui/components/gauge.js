/**
 * gauge.js
 * ---------------------------------------------------------------------------
 * Smart Drive AI - OBD gösterge bileşeni (<sda-gauge>).
 *
 * Tasarımlar (kayıtlı kullanıcı seçimleriyle uyumlu, adlar değişmedi):
 *   analog-classic : Çerçeveli klasik kadran + sivri ibre + ölçek
 *   analog-modern  : Parlayan degrade yay + ince ölçek + büyük okuma
 *   digital-card   : Dijital kart + alt ilerleme çubuğu
 *   digital-modern : Dairesel degrade halka + dijital okuma
 *   hybrid         : İnce yay + ibre + büyük dijital okuma
 *   compact        : Kompakt satır + degrade çubuk
 *   neon-redline   : Neon çizgili koyu kadran, değere göre yanan çizgiler + redline
 *   led-segments   : Segmentli LED şerit yay + dev dijital okuma
 *   racing-tacho   : Karbon zemin, krom çerçeve, kırmızı ibre, redline kaması
 *   holo-ring      : Hologram halkalar + parlayan işaretçi
 *
 * Eski kayıtlar: arc -> analog-modern, needle -> analog-classic,
 *                digital -> digital-card, bar -> compact
 *
 * Özellikler:
 *  - Yapı yalnızca ölçek/stil değişince yeniden kurulur; değer değişince
 *    ibre/yay/sayı AKICI biçimde animasyonla (rAF) güncellenir.
 *  - Tehlike eşiği ölçek üzerinde kırmızı bölge olarak gösterilir.
 *  - state="nodata" → değer "--" ve boş yay; state="stale" → soluk gösterim
 *    (veri bir süredir gelmiyor); aksi halde canlı.
 *
 * Öznitelikler: value, min, max, label, unit, size(sm|md|lg), variant,
 *               danger-above, color-hue, state(live|stale|nodata)
 * ---------------------------------------------------------------------------
 */

const ARC_DEGREES = 270;
const ARC_START_DEGREE = 135;
const DEFAULT_TICK_COUNT = 9;
/** Gösterge yumuşatma zaman sabiti (sn): küçük = hızlı takip, büyük = daha yumuşak. */
const GAUGE_TAU_S = 0.11;
const C = { cx: 80, cy: 80, r: 61 };

const LEGACY_ALIASES = {
  arc: 'analog-modern',
  needle: 'analog-classic',
  digital: 'digital-card',
  bar: 'compact',
};

const VALID_VARIANTS = new Set([
  'analog-classic', 'analog-modern', 'digital-card', 'digital-modern', 'hybrid', 'compact',
  'neon-redline', 'led-segments', 'racing-tacho', 'holo-ring',
]);

let gaugeInstanceCounter = 0;

function normalizeVariant(value) {
  const v = LEGACY_ALIASES[value] ?? value;
  return VALID_VARIANTS.has(v) ? v : 'analog-modern';
}

function point(radius, angleDeg, cx = C.cx, cy = C.cy) {
  const a = (angleDeg * Math.PI) / 180;
  return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
}

/** Ölçek üzerinde f0..f1 (0..1) aralığındaki yay yolu. */
function arcBetween(radius, f0, f1) {
  const a0 = Math.max(0, Math.min(1, f0));
  const a1 = Math.max(0, Math.min(1, f1));
  const sweep = ARC_DEGREES * (a1 - a0);
  if (sweep <= 0.01) return '';
  const s = point(radius, ARC_START_DEGREE + ARC_DEGREES * a0);
  const e = point(radius, ARC_START_DEGREE + ARC_DEGREES * a1);
  return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${radius} ${radius} 0 ${sweep > 180 ? 1 : 0} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
}

const escapeHtml = (value) => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#039;');


export class SdaGauge extends HTMLElement {
  static get observedAttributes() {
    return ['value', 'min', 'max', 'label', 'unit', 'size', 'variant', 'danger-above', 'color-hue', 'state'];
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._uid = `g${++gaugeInstanceCounter}`;
    this._structureKey = '';
    this._shown = null; // ekranda gösterilen (animasyonlu) değer
    this._raf = 0;
    this._refs = {};
  }

  connectedCallback() { this.update(true); }

  disconnectedCallback() { cancelAnimationFrame(this._raf); this._raf = 0; }

  attributeChangedCallback(name) {
    if (this.isConnected) this.update(name !== 'value' && name !== 'state');
  }

  // ---------------------------------------------------------------- model ---

  readModel() {
    const num = (name, fallback) => {
      const raw = this.getAttribute(name);
      const n = raw === null || raw === '' ? NaN : Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    const min = num('min', 0);
    const maxRaw = num('max', 100);
    const max = maxRaw > min ? maxRaw : min + 100;
    const sizeAttr = this.getAttribute('size');
    const hue = this.getAttribute('color-hue');
    const danger = this.getAttribute('danger-above');
    return {
      min,
      max,
      value: num('value', min),
      label: this.getAttribute('label') ?? '',
      unit: this.getAttribute('unit') ?? '',
      size: ['sm', 'md', 'lg'].includes(sizeAttr) ? sizeAttr : 'md',
      variant: normalizeVariant(this.getAttribute('variant')),
      dangerAbove: danger !== null && Number.isFinite(Number(danger)) ? Number(danger) : null,
      hue: hue !== null && Number.isFinite(Number(hue)) ? Number(hue) : null,
      state: ['stale', 'nodata'].includes(this.getAttribute('state')) ? this.getAttribute('state') : 'live',
    };
  }

  /** Yapıyı (gerekirse) yeniden kurar, ardından değeri/rengi/durumu uygular. */
  update(structural) {
    const m = this.readModel();
    const key = [m.variant, m.size, m.min, m.max, m.unit, m.label, m.dangerAbove, m.hue].join('|');
    if (structural || key !== this._structureKey || !this._refs.root) {
      this._structureKey = key;
      this.build(m);
    }
    this.applyState(m);
    this.animateTo(m);
  }

  fractionOf(v, m) {
    return Math.max(0, Math.min(1, (v - m.min) / (m.max - m.min)));
  }

  // ------------------------------------------------------------- building ---

  build(m) {
    const id = this._uid;
    const builders = {
      'analog-classic': () => this.svgDial(m, { mode: 'classic' }),
      'analog-modern': () => this.svgDial(m, { mode: 'modern' }),
      hybrid: () => this.svgDial(m, { mode: 'hybrid' }),
      'digital-modern': () => this.digitalRing(m),
      'digital-card': () => this.digitalCard(m),
      compact: () => this.compactRow(m),
      'neon-redline': () => this.neonRedline(m),
      'led-segments': () => this.ledSegments(m),
      'racing-tacho': () => this.racingTacho(m),
      'holo-ring': () => this.holoRing(m),
    };

    this.shadowRoot.innerHTML = `
      <style>${this.styles()}</style>
      <div class="gauge-root" data-variant="${m.variant}" data-size="${m.size}" role="img">
        <svg width="0" height="0" style="position:absolute" aria-hidden="true">
          <defs>
            <linearGradient id="${id}-grad" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0%" style="stop-color:color-mix(in srgb, var(--c) 70%, black)"/>
              <stop offset="55%" style="stop-color:var(--c)"/>
              <stop offset="100%" style="stop-color:color-mix(in srgb, var(--c) 62%, white)"/>
            </linearGradient>
            <linearGradient id="${id}-chrome" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#f6f8fa"/><stop offset="35%" stop-color="#8b929b"/>
              <stop offset="60%" stop-color="#eceff2"/><stop offset="100%" stop-color="#5f6671"/>
            </linearGradient>
            <pattern id="${id}-carbon" width="4" height="4" patternUnits="userSpaceOnUse">
              <rect width="4" height="4" fill="#0e1115"/>
              <rect width="2" height="2" fill="#1a1f26"/><rect x="2" y="2" width="2" height="2" fill="#1a1f26"/>
            </pattern>
            <radialGradient id="${id}-face" cx="50%" cy="46%" r="60%">
              <stop offset="0%" style="stop-color:color-mix(in srgb, var(--c) 16%, #0b0e13)"/>
              <stop offset="70%" stop-color="#0b0e13"/><stop offset="100%" stop-color="#06080b"/>
            </radialGradient>
            <radialGradient id="${id}-glow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" style="stop-color:color-mix(in srgb, var(--c) 30%, transparent)"/>
              <stop offset="100%" stop-color="transparent"/>
            </radialGradient>
          </defs>
        </svg>
        ${builders[m.variant]()}
        ${m.label ? `<div class="label">${escapeHtml(m.label)}</div>` : ''}
      </div>`;

    const q = (sel) => this.shadowRoot.querySelector(sel);
    this._refs = {
      root: q('.gauge-root'),
      arc: q('[data-arc]'),
      needle: q('[data-needle]'),
      val: q('[data-val]'),
      bar: q('[data-bar]'),
      ring: q('[data-ring]'),
      ticks: [...this.shadowRoot.querySelectorAll('[data-tick]')],
      segs: [...this.shadowRoot.querySelectorAll('[data-seg]')],
    };
    this._shown = null; // yapı değişince animasyonu baştan değil, doğrudan hedefe oturt
  }

  /** Dairesel ölçek çizgileri + etiketleri (majör) ve ara (minör) çizgiler. */
  ticks(m, { labels = true, inner = 9, minorInner = 5 } = {}) {
    const values = this.scaleValues(m.min, m.max, m.unit);
    const step = values.length > 1 ? values[1] - values[0] : (m.max - m.min);
    const out = [];
    // Minör çizgiler: majör aralığı 4 parçaya böl.
    if (values.length > 1) {
      const minorStep = step / 4;
      for (let v = values[0] - step; v <= m.max + 1e-9; v += minorStep) {
        if (v < m.min - 1e-9) continue;
        const isMajor = values.some((mv) => Math.abs(mv - v) < minorStep / 4);
        if (isMajor) continue;
        const f = this.fractionOf(v, m);
        const a = ARC_START_DEGREE + ARC_DEGREES * f;
        const p1 = point(C.r + 3, a);
        const p2 = point(C.r - minorInner, a);
        out.push(`<line class="tick-minor" x1="${p1.x.toFixed(2)}" y1="${p1.y.toFixed(2)}" x2="${p2.x.toFixed(2)}" y2="${p2.y.toFixed(2)}"/>`);
      }
    }
    for (const v of values) {
      const f = this.fractionOf(v, m);
      const a = ARC_START_DEGREE + ARC_DEGREES * f;
      const p1 = point(C.r + 5, a);
      const p2 = point(C.r - inner, a);
      out.push(`<line class="tick-major" x1="${p1.x.toFixed(2)}" y1="${p1.y.toFixed(2)}" x2="${p2.x.toFixed(2)}" y2="${p2.y.toFixed(2)}"/>`);
      if (labels) {
        const t = point(C.r - inner - 8, a);
        out.push(`<text class="scale-text" x="${t.x.toFixed(2)}" y="${(t.y + 1.8).toFixed(2)}" text-anchor="middle">${this.formatScale(v)}</text>`);
      }
    }
    return out.join('');
  }

  dangerZone(m, width) {
    if (m.dangerAbove === null || m.dangerAbove >= m.max) return '';
    const d = arcBetween(C.r, this.fractionOf(m.dangerAbove, m), 1);
    return d ? `<path d="${d}" class="danger-zone" stroke-width="${width}"/>` : '';
  }

  svgDial(m, { mode }) {
    const trackW = mode === 'modern' ? 9 : mode === 'hybrid' ? 5 : 4;
    const big = m.size === 'lg';
    const valueArc = mode !== 'classic'
      ? `<path data-arc d="${arcBetween(C.r, 0, 1)}" pathLength="1000" class="value-arc" stroke="url(#${this._uid}-grad)" stroke-width="${trackW}"/>`
      : '';
    const bezel = mode === 'classic'
      ? `<circle cx="80" cy="80" r="73" class="bezel-outer"/><circle cx="80" cy="80" r="69" class="bezel-inner"/>`
      : '';
    const needleLen = mode === 'classic' ? C.r - 6 : C.r - 14;
    const needle = mode === 'modern'
      ? `<g data-needle><circle cx="${80 + C.r - 22}" cy="80" r="3.2" class="needle-dot"/></g>`
      : `<g data-needle><path d="M ${80 - 13} ${80 - 2.6} L ${80 + needleLen} 80 L ${80 - 13} ${80 + 2.6} Z" class="needle-body"/></g>`;
    const hub = mode === 'modern'
      ? ''
      : `<circle cx="80" cy="80" r="7" class="hub"/><circle cx="80" cy="80" r="2.6" class="hub-center"/>`;
    const readoutStyle = mode === 'hybrid' ? 'justify-content:flex-end;padding-bottom:9%;' : 'justify-content:flex-end;padding-bottom:13%;';
    const valueSize = mode === 'classic' ? (big ? 17 : 15) : (big ? 21 : 18);

    return `
      <div class="wrap">
        <svg viewBox="0 0 160 160" aria-hidden="true">
          ${bezel}
          <path d="${arcBetween(C.r, 0, 1)}" class="track" stroke-width="${trackW}"/>
          ${this.dangerZone(m, trackW)}
          ${valueArc}
          ${this.ticks(m, { labels: mode !== 'hybrid' || big, inner: mode === 'modern' ? 11 : 9 })}
          ${needle}
          ${hub}
        </svg>
        <div class="readout" style="${readoutStyle}">
          <span class="val" data-val style="--fs:${valueSize}cqw">--</span>
          <span class="unit">${escapeHtml(m.unit)}</span>
        </div>
      </div>`;
  }

  digitalRing(m) {
    const r = 61;
    return `
      <div class="wrap">
        <div class="ring-box">
          <svg viewBox="0 0 160 160" aria-hidden="true" style="position:absolute;inset:0;">
            <circle cx="80" cy="80" r="${r}" fill="none" class="track" stroke-width="9"/>
            <circle data-ring cx="80" cy="80" r="${r}" fill="none" class="value-arc" stroke="url(#${this._uid}-grad)"
              stroke-width="9" pathLength="1000" transform="rotate(-90 80 80)"/>
          </svg>
          <div class="readout">
            <span class="val" data-val style="--fs:${m.size === 'lg' ? 24 : 21}cqw">--</span>
            <span class="unit">${escapeHtml(m.unit)}</span>
          </div>
        </div>
      </div>`;
  }

  digitalCard(m) {
    return `
      <div class="wrap">
        <div class="digital-card">
          <span class="val" data-val style="--fs:${m.size === 'lg' ? 25 : 22}cqw">--</span>
          <span class="unit">${escapeHtml(m.unit)}</span>
          <div class="bar-track bar-track--card"><div class="bar-fill" data-bar></div></div>
        </div>
      </div>`;
  }

  compactRow(m) {
    const dangerMark = m.dangerAbove !== null && m.dangerAbove < m.max
      ? `<span class="bar-danger" style="left:${(this.fractionOf(m.dangerAbove, m) * 100).toFixed(1)}%"></span>` : '';
    return `
      <div class="wrap">
        <div class="compact-box">
          <div class="compact-line">
            <span class="val" data-val style="--fs:${m.size === 'lg' ? 15 : 13}cqw">--</span>
            <span class="unit">${escapeHtml(m.unit)}</span>
          </div>
          <div class="bar-track"><div class="bar-fill" data-bar></div>${dangerMark}</div>
        </div>
      </div>`;
  }

  /** Majör + minör ölçek konumlarını (f: 0..1) ve majör değerlerini döndürür. */
  tickPositions(m) {
    const majors = this.scaleValues(m.min, m.max, m.unit);
    const step = majors.length > 1 ? majors[1] - majors[0] : (m.max - m.min);
    const list = [];
    const seen = new Set();
    const add = (v, major) => {
      if (v < m.min - 1e-9 || v > m.max + 1e-9) return;
      const key = v.toFixed(4);
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ v, f: this.fractionOf(v, m), major });
    };
    for (const v of majors) add(v, true);
    if (majors.length > 1) {
      for (let v = majors[0] - step; v <= m.max + step; v += step / 4) add(Number(v.toFixed(6)), false);
    }
    return { list: list.sort((a, b) => a.f - b.f), majors };
  }

  neonRedline(m) {
    const { list, majors } = this.tickPositions(m);
    const dangerF = m.dangerAbove !== null ? this.fractionOf(m.dangerAbove, m) : 2;
    const ticks = list.map((t) => {
      const a = ARC_START_DEGREE + ARC_DEGREES * t.f;
      const p1 = point(61, a);
      const p2 = point(t.major ? 48 : 53, a);
      return `<line data-tick data-f="${t.f.toFixed(4)}" data-danger="${t.f >= dangerF ? 1 : 0}" class="nt${t.major ? ' nt-major' : ''}" x1="${p1.x.toFixed(2)}" y1="${p1.y.toFixed(2)}" x2="${p2.x.toFixed(2)}" y2="${p2.y.toFixed(2)}"/>`;
    }).join('');
    const labels = majors.map((v) => {
      const t = point(35, ARC_START_DEGREE + ARC_DEGREES * this.fractionOf(v, m));
      return `<text class="scale-text scale-text--neon" x="${t.x.toFixed(2)}" y="${(t.y + 1.8).toFixed(2)}" text-anchor="middle">${this.formatScale(v)}</text>`;
    }).join('');
    return `
      <div class="wrap">
        <svg viewBox="0 0 160 160" aria-hidden="true">
          <circle cx="80" cy="80" r="75" fill="url(#${this._uid}-face)"/>
          <circle cx="80" cy="80" r="75" class="neon-rim"/>
          <circle cx="80" cy="80" r="70" class="neon-rim-inner"/>
          ${ticks}
          ${labels}
          <g data-needle>
            <line x1="${80 - 15}" y1="80" x2="${80 + 50}" y2="80" class="neon-needle"/>
            <circle cx="${80 + 50}" cy="80" r="2.2" class="needle-dot"/>
          </g>
          <circle cx="80" cy="80" r="7.5" class="neon-hub"/>
          <circle cx="80" cy="80" r="2.6" class="hub"/>
        </svg>
        <div class="readout" style="justify-content:flex-end;padding-bottom:7%;">
          <span class="val val--glow" data-val style="--fs:${m.size === 'lg' ? 14 : 12.5}cqw">--</span>
          <span class="unit">${escapeHtml(m.unit)}</span>
        </div>
      </div>`;
  }

  ledSegments(m) {
    const N = 40;
    const gap = 0.006;
    const dangerF = m.dangerAbove !== null ? this.fractionOf(m.dangerAbove, m) : 2;
    const segs = [];
    for (let i = 0; i < N; i += 1) {
      const f0 = i / N + gap;
      const f1 = (i + 1) / N - gap;
      const center = (i + 0.5) / N;
      const d = arcBetween(C.r, f0, f1);
      if (!d) continue;
      segs.push(`<path data-seg data-f="${center.toFixed(4)}" data-danger="${center >= dangerF ? 1 : 0}" d="${d}" class="seg" style="--so:${(0.5 + 0.5 * center).toFixed(2)}" stroke-width="10"/>`);
    }
    const lo = point(C.r, ARC_START_DEGREE);
    const hi = point(C.r, ARC_START_DEGREE + ARC_DEGREES);
    return `
      <div class="wrap">
        <svg viewBox="0 0 160 160" aria-hidden="true">
          <circle cx="80" cy="80" r="46" fill="url(#${this._uid}-glow)"/>
          <path d="${arcBetween(C.r + 9, 0, 1)}" class="seg-hair" stroke-width="1"/>
          <path d="${arcBetween(C.r - 9, 0, 1)}" class="seg-hair" stroke-width="1"/>
          ${segs.join('')}
          <text class="scale-text" x="${lo.x.toFixed(1)}" y="${(lo.y + 12).toFixed(1)}" text-anchor="middle">${this.formatScale(m.min)}</text>
          <text class="scale-text" x="${hi.x.toFixed(1)}" y="${(hi.y + 12).toFixed(1)}" text-anchor="middle">${this.formatScale(m.max)}</text>
        </svg>
        <div class="readout">
          <span class="val val--glow" data-val style="--fs:${m.size === 'lg' ? 25 : 22}cqw">--</span>
          <span class="unit">${escapeHtml(m.unit)}</span>
        </div>
      </div>`;
  }

  racingTacho(m) {
    const id = this._uid;
    const { list, majors } = this.tickPositions(m);
    const ticks = list.map((t) => {
      const a = ARC_START_DEGREE + ARC_DEGREES * t.f;
      const p1 = point(61, a);
      const p2 = point(t.major ? 50 : 55, a);
      return `<line class="${t.major ? 'rt-major' : 'rt-minor'}" x1="${p1.x.toFixed(2)}" y1="${p1.y.toFixed(2)}" x2="${p2.x.toFixed(2)}" y2="${p2.y.toFixed(2)}"/>`;
    }).join('');
    const labels = majors.map((v) => {
      const t = point(40, ARC_START_DEGREE + ARC_DEGREES * this.fractionOf(v, m));
      return `<text class="rt-num" x="${t.x.toFixed(2)}" y="${(t.y + 2.8).toFixed(2)}" text-anchor="middle">${this.formatScale(v)}</text>`;
    }).join('');
    const redline = m.dangerAbove !== null && m.dangerAbove < m.max
      ? `<path d="${arcBetween(66, this.fractionOf(m.dangerAbove, m), 1)}" class="rt-redline" stroke-width="5"/>` : '';
    return `
      <div class="wrap">
        <svg viewBox="0 0 160 160" aria-hidden="true">
          <circle cx="80" cy="80" r="77" fill="url(#${id}-chrome)"/>
          <circle cx="80" cy="80" r="73" fill="#07090c"/>
          <circle cx="80" cy="80" r="71" fill="url(#${id}-carbon)"/>
          <circle cx="80" cy="80" r="71" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="1"/>
          ${redline}
          ${ticks}
          ${labels}
          <rect x="57" y="107" width="46" height="25" rx="5" fill="#04060a" stroke="#2c333b" stroke-width="1"/>
          <g data-needle>
            <path d="M ${80 - 14} ${80 - 3.2} L ${80 + 62} 80 L ${80 - 14} ${80 + 3.2} Z" class="rt-needle"/>
          </g>
          <circle cx="80" cy="80" r="10" fill="url(#${id}-chrome)"/>
          <circle cx="80" cy="80" r="5.5" fill="#0b0e12"/>
          <circle cx="80" cy="80" r="2" class="hub"/>
        </svg>
        <div class="readout" style="inset:auto;left:0;right:0;top:66.9%;height:15.6%;justify-content:center;">
          <span class="val val--digital" data-val style="--fs:${m.size === 'lg' ? 7.2 : 6.8}cqw;line-height:1;margin:0">--</span>
        </div>
        <div class="readout" style="inset:auto;left:0;right:0;top:83.5%;justify-content:flex-start;">
          <span class="unit unit--tiny" style="margin-top:0">${escapeHtml(m.unit)}</span>
        </div>
      </div>`;
  }

  holoRing(m) {
    const id = this._uid;
    const dz = this.dangerZone(m, 4).replace('class="danger-zone"', 'class="danger-zone danger-zone--holo"');
    return `
      <div class="wrap">
        <svg viewBox="0 0 160 160" aria-hidden="true">
          <circle cx="80" cy="80" r="52" fill="url(#${id}-glow)"/>
          <g class="holo-spin"><circle cx="80" cy="80" r="74" class="holo-dash"/></g>
          <g class="holo-spin holo-spin--rev"><circle cx="80" cy="80" r="55" class="holo-dash holo-dash--fine"/></g>
          <path d="${arcBetween(C.r + 5, 0, 1)}" class="track" stroke-width="2.4"/>
          ${dz}
          <path data-arc d="${arcBetween(C.r + 5, 0, 1)}" pathLength="1000" class="value-arc" stroke="url(#${id}-grad)" stroke-width="4.6"/>
          <g data-needle><circle cx="${80 + C.r + 5}" cy="80" r="5" class="needle-dot"/></g>
        </svg>
        <div class="readout">
          <span class="val val--glow" data-val style="--fs:${m.size === 'lg' ? 24 : 21}cqw">--</span>
          <span class="unit">${escapeHtml(m.unit)}</span>
        </div>
      </div>`;
  }

  // -------------------------------------------------------------- dynamic ---

  applyState(m) {
    const { root } = this._refs;
    if (!root) return;
    const danger = m.dangerAbove !== null && m.value > m.dangerAbove && m.state === 'live';
    const accent = m.hue !== null ? `hsl(${m.hue} 92% 58%)` : 'var(--sda-accent, #FF8A3D)';
    root.style.setProperty('--c', danger ? 'var(--sda-danger, #FF5A5F)' : accent);
    root.dataset.state = m.state;
    root.dataset.danger = danger ? '1' : '0';
    root.setAttribute('aria-label', m.state === 'nodata'
      ? `${m.label}: veri yok`
      : `${m.label}: ${this.formatValue(m.value)} ${m.unit}`);
  }

  /**
   * Değeri hedefe KESİNTİSİZ yumuşatarak yaklaştırır. Eskiden her yeni okumada easeOut animasyonu baştan
   * başlıyordu: her örnekte hızlı kalkıp yavaşça durduğundan akış "kesik kesik" görünüyordu. Şimdi tek bir
   * çizim döngüsü, gösterilen değeri en son hedefe üstel olarak yaklaştırır; yeni örnek gelince hız
   * süreksizliği olmaz (sürekli, akıcı hareket).
   */
  animateTo(m) {
    this._m = m;
    const target = m.state === 'nodata' ? m.min : Math.max(m.min, Math.min(m.max, m.value));
    this._target = target;
    const eps = (m.max - m.min) * 0.0005;
    if (this._shown === null || Math.abs(this._shown - target) < eps) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      this._shown = target;
      this.paint(target, m);
      return;
    }
    if (this._raf) return; // döngü zaten çalışıyor: yeni hedefi kendisi izler
    this._last = performance.now();
    const step = (now) => {
      const dt = Math.min(0.1, Math.max(0.001, (now - this._last) / 1000));
      this._last = now;
      const mm = this._m;
      const tgt = this._target;
      this._shown += (tgt - this._shown) * (1 - Math.exp(-dt / GAUGE_TAU_S));
      if (Math.abs(tgt - this._shown) < (mm.max - mm.min) * 0.0005) {
        this._shown = tgt;
        this.paint(tgt, mm);
        this._raf = 0;
        return;
      }
      this.paint(this._shown, mm);
      this._raf = requestAnimationFrame(step);
    };
    this._raf = requestAnimationFrame(step);
  }

  paint(v, m) {
    const f = this.fractionOf(v, m);
    const r = this._refs;
    const noData = m.state === 'nodata';

    if (r.arc) {
      r.arc.style.strokeDasharray = `${(f * 1000).toFixed(1)} 1000`;
      r.arc.style.opacity = f <= 0.001 ? '0' : '1';
    }
    if (r.ring) {
      r.ring.style.strokeDasharray = `${(f * 1000).toFixed(1)} 1000`;
      r.ring.style.opacity = f <= 0.001 ? '0' : '1';
    }
    if (r.needle) r.needle.setAttribute('transform', `rotate(${(ARC_START_DEGREE + ARC_DEGREES * f).toFixed(2)} 80 80)`);
    if (r.bar) r.bar.style.width = `${(f * 100).toFixed(1)}%`;
    if (r.ticks?.length) {
      for (const t of r.ticks) t.classList.toggle('on', !noData && Number(t.dataset.f) <= f + 1e-6);
    }
    if (r.segs?.length) {
      for (const g of r.segs) g.classList.toggle('on', !noData && Number(g.dataset.f) <= f);
    }
    if (r.val) r.val.textContent = noData ? '--' : this.formatValue(v);
  }

  // ------------------------------------------------------------- helpers ---

  formatValue(value) {
    if (!Number.isFinite(value)) return '--';
    // Hız ve motor devri her zaman TAM SAYI (animasyon ara değerleri 3,4 gibi görünmesin).
    if (/^(km\/h|mph|rpm)$/i.test(this.getAttribute('unit') ?? '')) return Math.round(value).toLocaleString('tr-TR', { useGrouping: false });
    if (Math.abs(value) >= 1000) return Math.round(value).toLocaleString('tr-TR');
    if (Number.isInteger(value)) return String(value);
    return Number(value.toFixed(1)).toString();
  }

  formatScale(value) {
    if (Math.abs(value) >= 1000) return `${Math.round(value / 1000)}k`;
    if (Number.isInteger(value)) return String(value);
    return String(Number(value.toFixed(1)));
  }

  scaleValues(min, max, unit) {
    const range = max - min;
    const u = String(unit).toLowerCase();
    let step;
    if (u === 'km/h' || u === 'mph') step = range > 160 ? 40 : 20;
    else if (u === 'rpm') step = 1000;
    else if (u === '°c' || u === '°f') step = 20;
    else if (u === 'v') step = range <= 10 ? 1 : 2;
    else if (u === '%') step = 20;
    else if (u === 'λ') step = 0.2;
    else if (u === '°') step = range <= 160 ? 20 : 10;
    else if (u === 'kpa') step = 50;
    else if (u === 'g/s') step = 100;
    else if (u === 'l/h') step = 10;
    else if (u === 'l/100km') step = 5;
    else if (u === 's') step = 3000;
    else if (u === 'km') step = range > 10000 ? 10000 : 1000;
    else {
      const raw = range / DEFAULT_TICK_COUNT;
      const magnitude = 10 ** Math.floor(Math.log10(Math.max(raw, 0.000001)));
      const normalized = raw / magnitude;
      step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
    }
    const values = [];
    const start = Math.ceil(min / step - 1e-9) * step;
    for (let v = start; v <= max + 1e-9; v += step) {
      values.push(Number(v.toFixed(4)));
      if (values.length > 25) break;
    }
    if (!values.length) values.push(min);
    return values;
  }

  // --------------------------------------------------------------- styles ---

  styles() {
    return `
      :host { display:block; width:100%; min-width:0; font-family:var(--sda-font-body, Inter, sans-serif); color:var(--sda-text-primary,#EDEFF2); }
      .gauge-root { --c: var(--sda-accent,#FF8A3D); width:100%; display:flex; flex-direction:column; align-items:center; box-sizing:border-box; transition:opacity .4s ease; }
      .gauge-root[data-state="stale"] { opacity:.5; }
      .gauge-root[data-state="nodata"] { opacity:.62; }
      .wrap { position:relative; width:min(100%,330px); flex:none; container-type:inline-size; }
      :host([size="sm"]) .wrap { max-width:155px; }
      :host([size="md"]) .wrap { max-width:230px; }
      :host([size="lg"]) .wrap { max-width:330px; }
      @media (orientation:landscape) {
        :host([size="sm"]) .wrap { max-width:96px; }
        :host([size="md"]) .wrap { max-width:116px; }
        :host([size="lg"]) .wrap { max-width:250px; }
        .label { margin-top:4px; }
      }
      svg { display:block; width:100%; height:auto; overflow:visible; }

      .readout { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; pointer-events:none; }
      .val { font-family:var(--sda-font-display,'JetBrains Mono',monospace); font-variant-numeric:tabular-nums; color:var(--sda-text-primary,#EDEFF2);
             font-size:1.8rem; font-size:var(--fs, 18cqw); line-height:.98; font-weight:500; letter-spacing:-.02em; white-space:nowrap;
             transition:color .3s ease; }
      .gauge-root[data-danger="1"] .val { color:var(--sda-danger,#FF5A5F); }
      .unit { color:var(--sda-text-muted,#8B93A1); font-size:.74rem; font-size:7.2cqw; letter-spacing:.04em; margin-top:.35em; white-space:nowrap; }
      .label { width:100%; box-sizing:border-box; margin-top:10px; padding:0 8px; text-align:center; font-size:.78rem; line-height:1.25;
               text-transform:uppercase; letter-spacing:.09em; font-weight:600; color:var(--sda-text-muted,#8B93A1); overflow-wrap:anywhere; }
      :host([size="sm"]) .label { font-size:.66rem; margin-top:7px; }
      :host([size="lg"]) .label { font-size:.88rem; margin-top:12px; }

      .track { fill:none; stroke:var(--sda-arc-track,rgba(255,255,255,.07)); stroke-linecap:round; }
      .danger-zone { fill:none; stroke:var(--sda-danger,#FF5A5F); stroke-linecap:butt; opacity:.4; }
      .value-arc { fill:none; stroke-linecap:round; transition:opacity .25s ease;
                   filter:drop-shadow(0 0 5px color-mix(in srgb, var(--c) var(--sda-gauge-glow,60%), transparent)); }
      .tick-major { stroke:var(--sda-text-muted,#8B93A1); stroke-width:1.6; stroke-linecap:round; opacity:.85; }
      .tick-minor { stroke:var(--sda-text-faint,#5A6270); stroke-width:.9; stroke-linecap:round; opacity:.7; }
      .scale-text { fill:var(--sda-text-muted,#9299A6); font-size:6px; font-family:var(--sda-font-body,Inter,sans-serif); font-weight:600; }
      .bezel-outer { fill:none; stroke:var(--sda-hairline,rgba(255,255,255,.1)); stroke-width:1.5; }
      .bezel-inner { fill:color-mix(in srgb, var(--sda-bg-base,#14171C) 55%, transparent); stroke:var(--sda-hairline,rgba(255,255,255,.08)); stroke-width:1; }
      .needle-body { fill:var(--c); filter:drop-shadow(0 0 3px color-mix(in srgb, var(--c) 70%, transparent)); transition:fill .3s ease; }
      /* Beyaz nokta açık temada beyaz kartta kayboluyordu: renkli çerçeve her iki temada da görünür kılar. */
      .needle-dot { fill:#fff; stroke:var(--c); stroke-width:1.3; filter:drop-shadow(0 0 4px color-mix(in srgb, var(--c) var(--sda-gauge-glow,60%), transparent)); }
      .hub { fill:var(--c); filter:drop-shadow(0 0 4px color-mix(in srgb, var(--c) 60%, transparent)); }
      .hub-center { fill:var(--sda-bg-base,#14171C); }

      .ring-box { position:relative; width:100%; aspect-ratio:1; border-radius:50%; display:flex; align-items:center; justify-content:center;
                  background:radial-gradient(circle at 50% 45%, color-mix(in srgb, var(--c) 11%, transparent), transparent 62%); }
      .ring-box .readout { inset:14%; }

      .digital-card, .compact-box { box-sizing:border-box; width:100%; border-radius:18px; display:flex; flex-direction:column; align-items:center; justify-content:center;
                  background:linear-gradient(150deg, var(--sda-bg-elevated,#242933), var(--sda-bg-surface,#1C2027));
                  border:1px solid var(--sda-hairline,rgba(255,255,255,.08)); box-shadow:inset 0 1px 0 rgba(255,255,255,.04); }
      .digital-card { min-height:140px; padding:22px 18px 20px; }
      .compact-box { min-height:104px; padding:16px 16px 18px; }
      .compact-line { display:flex; align-items:baseline; justify-content:center; gap:7px; }
      .compact-line .unit { margin-top:0; }
      .bar-track { position:relative; width:88%; height:8px; margin-top:14px; border-radius:99px; background:var(--sda-arc-track,rgba(255,255,255,.08)); overflow:visible; }
      .bar-track--card { width:100%; height:6px; margin-top:16px; }
      .bar-fill { height:100%; width:0; border-radius:99px; background:linear-gradient(90deg, color-mix(in srgb, var(--c) 65%, black), var(--c));
                  box-shadow:0 0 10px color-mix(in srgb, var(--c) 55%, transparent); transition:background .3s ease; }
      .bar-danger { position:absolute; top:-3px; width:2px; height:14px; border-radius:2px; background:var(--sda-danger,#FF5A5F); opacity:.75; }

      /* ---- Neon Spor ---- */
      .neon-rim { fill:none; stroke:var(--c); stroke-width:1.6; filter:drop-shadow(0 0 4px var(--c)); opacity:.9; }
      .neon-rim-inner { fill:none; stroke:rgba(255,255,255,.08); stroke-width:1; }
      .nt { stroke:#6b7480; stroke-width:1.1; stroke-linecap:round; opacity:.5; transition:stroke .2s, opacity .2s; }
      .nt-major { stroke-width:2; }
      .nt.on { stroke:var(--c); opacity:1; filter:drop-shadow(0 0 2.5px var(--c)); }
      .nt.on[data-danger="1"] { stroke:var(--sda-danger,#FF5A5F); filter:drop-shadow(0 0 3px var(--sda-danger,#FF5A5F)); }
      .scale-text--neon { fill:#aeb6c2; font-size:5.6px; }
      .neon-needle { stroke:var(--c); stroke-width:2.2; stroke-linecap:round; filter:drop-shadow(0 0 3px var(--c)); }
      .neon-hub { fill:#0b0e13; stroke:var(--c); stroke-width:1.8; filter:drop-shadow(0 0 3px var(--c)); }
      /* Yalnızca kendi KOYU kadranı olan Neon Spor'da yazı sabit açık renk; LED Şerit ve Hologram'ın zemini kartın
         kendisi olduğundan yazı temanın rengini alır (eskiden açık temada beyaz kartta beyaz yazı görünmüyordu). */
      [data-variant="neon-redline"] .val { color:#f4f6f9; }
      [data-variant="neon-redline"] .unit { color:#9ca5b2; }
      .val--glow { text-shadow:0 0 14px color-mix(in srgb, var(--c) var(--sda-gauge-glow,60%), transparent), 0 0 3px color-mix(in srgb, var(--c) var(--sda-gauge-glow,60%), transparent); }

      /* ---- LED Şerit ---- */
      .seg { fill:none; stroke:var(--sda-gauge-off,rgba(255,255,255,.1)); stroke-linecap:butt; transition:stroke .15s, filter .15s; }
      .seg.on { stroke:var(--c); opacity:var(--so,1); filter:drop-shadow(0 0 3.5px var(--c)); }
      .seg.on[data-danger="1"] { stroke:var(--sda-danger,#FF5A5F); opacity:1; filter:drop-shadow(0 0 4px var(--sda-danger,#FF5A5F)); }
      .seg-hair { fill:none; stroke:var(--sda-hairline,rgba(255,255,255,.09)); }

      /* ---- Yarış Kadranı ---- */
      .rt-major { stroke:#fff; stroke-width:2.1; stroke-linecap:round; }
      .rt-minor { stroke:#8e97a3; stroke-width:1; stroke-linecap:round; }
      .rt-num { fill:#fff; font-size:9px; font-weight:800; font-style:italic; font-family:var(--sda-font-body,Inter,sans-serif); }
      .rt-redline { fill:none; stroke:#ff2d3a; stroke-linecap:butt; filter:drop-shadow(0 0 3px rgba(255,45,58,.7)); }
      .rt-needle { fill:var(--c); stroke:#fff; stroke-width:.5; filter:drop-shadow(0 1px 2.5px rgba(0,0,0,.8)); }
      .val--digital { color:var(--c) !important; font-weight:700; letter-spacing:.02em; text-shadow:0 0 8px color-mix(in srgb, var(--c) 60%, transparent); }
      .unit--tiny { font-size:5cqw; margin-top:.15em; color:#8e97a3 !important; }

      /* ---- Hologram ---- */
      .holo-dash { fill:none; stroke:var(--c); stroke-width:1.2; stroke-dasharray:.8 3.6; stroke-linecap:round; opacity:.55; }
      .holo-dash--fine { stroke-dasharray:.5 2.4; opacity:.35; }
      .holo-spin { transform-origin:80px 80px; animation:sda-holo-spin 46s linear infinite; }
      .holo-spin--rev { animation-duration:70s; animation-direction:reverse; }
      @keyframes sda-holo-spin { to { transform:rotate(360deg); } }
      .danger-zone--holo { opacity:.75; }
      @media (prefers-reduced-motion: reduce) { .holo-spin { animation:none; } }
    `;
  }
}

customElements.define('sda-gauge', SdaGauge);
