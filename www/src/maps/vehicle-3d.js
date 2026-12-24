/**
 * vehicle-3d.js
 * ---------------------------------------------------------------------------
 * Haritadaki araç göstergesi: gövdesi burada hesaplanan küçük bir 3B model. Harita eğildikçe ve döndükçe araç da aynı
 * açıdan görünür. Model dosyası ya da ek kitaplık yoktur; tek bir WebGL yüzeyi bütün çizimlerde ortak kullanılır.
 *
 * Birim metredir: x sağ, y ileri, z yukarı. Cam, far, stop, jant gibi ayrıntıları parça gölgelendiricisi konuma göre boyar.
 * ---------------------------------------------------------------------------
 */

import { logWarn } from '../core/logger.js';

/** @type {[string, string][]} */
export const VEHICLE_SHAPES = [
  ['sedan', 'Sedan'], ['hatchback', 'Hatchback'], ['suv', 'SUV'], ['sport', 'Spor'],
  ['pickup', 'Pikap'], ['van', 'Hafif ticari'], ['arrow', 'Ok'], ['dot', 'Nokta'],
];

/** @type {[string, string, string][]} anahtar, ad, renk */
export const VEHICLE_COLORS = [
  ['red', 'Kırmızı', '#c8141e'], ['white', 'Beyaz', '#eef0f2'], ['black', 'Siyah', '#1b1d21'], ['gray', 'Gri', '#7d848d'],
  ['blue', 'Mavi', '#1450b8'], ['green', 'Yeşil', '#146b45'], ['yellow', 'Sarı', '#f5b400'], ['orange', 'Turuncu', '#f0620f'],
];

/**
 * Gövde ölçüleri. top: [y, yükseklik] gövde üst çizgisi (arkadan öne); glass: tavanın [arka cam altı, tavan arkası,
 * tavan önü, ön cam altı] y değerleri; roof: tavan yüksekliği; wheel: [arka aks, ön aks, yarıçap].
 */
const BODIES = {
  sedan: { len: 4.6, wid: 1.82, top: [[-2.3, 0.86], [-2.1, 1.0], [-1.5, 1.03], [0.9, 0.97], [1.9, 0.84], [2.3, 0.66]], glass: [-1.75, -0.95, 0.2, 1.05], roof: 1.46, wheel: [-1.4, 1.4, 0.33] },
  hatchback: { len: 4.1, wid: 1.8, top: [[-2.05, 0.92], [-1.9, 1.02], [0.95, 0.99], [1.7, 0.86], [2.05, 0.68]], glass: [-1.98, -1.55, 0.25, 1.1], roof: 1.5, wheel: [-1.28, 1.28, 0.33] },
  suv: { len: 4.6, wid: 1.92, top: [[-2.3, 1.05], [-2.15, 1.16], [0.95, 1.14], [1.95, 1.04], [2.3, 0.82]], glass: [-2.2, -1.8, 0.2, 1.05], roof: 1.76, wheel: [-1.38, 1.42, 0.4], rails: 1 },
  sport: { len: 4.45, wid: 1.94, top: [[-2.22, 0.84], [-2.05, 0.96], [-1.3, 0.95], [0.6, 0.84], [1.7, 0.72], [2.22, 0.5]], glass: [-1.75, -0.7, -0.1, 0.9], roof: 1.22, wheel: [-1.32, 1.34, 0.36], wing: 1 },
  pickup: { len: 5.2, wid: 1.92, top: [[-2.6, 1.08], [-2.5, 1.12], [1.15, 1.12], [2.2, 1.02], [2.6, 0.82]], glass: [-0.85, -0.62, 0.45, 1.25], roof: 1.78, wheel: [-1.6, 1.62, 0.41], bed: [-2.42, -0.98] },
  van: { len: 4.5, wid: 1.86, top: [[-2.25, 1.02], [-2.2, 1.08], [1.4, 1.08], [2.0, 0.94], [2.25, 0.74]], glass: [-2.24, -2.12, 0.75, 1.62], roof: 1.86, wheel: [-1.42, 1.45, 0.34], panel: 1 },
};

const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);
function profile(points, y) {
  for (let i = 1; i < points.length; i += 1) {
    if (y <= points[i][0]) return lerp(points[i - 1][1], points[i][1], smooth(Math.max(0, (y - points[i - 1][0]) / (points[i][0] - points[i - 1][0]))));
  }
  return points[points.length - 1][1];
}

/** Malzeme numaraları gölgelendiricideki `m` ile aynıdır. */
const MAT = { body: 0, cabin: 1, tyre: 2, rim: 3, ground: 4, dark: 5, arrow: 6, white: 7 };

/** Izgara yüzeyi (yumuşak normalli) ekler. fn(u,v) → [x,y,z], u ve v 0..1. */
function addGrid(out, nu, nv, material, fn) {
  const p = [];
  for (let i = 0; i <= nu; i += 1) for (let j = 0; j <= nv; j += 1) p.push(fn(i / nu, j / nv));
  const at = (i, j) => p[Math.min(nu, Math.max(0, i)) * (nv + 1) + Math.min(nv, Math.max(0, j))];
  const normal = (i, j) => {
    const [a, b, c, d] = [at(i + 1, j), at(i - 1, j), at(i, j + 1), at(i, j - 1)];
    const u = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const v = [c[0] - d[0], c[1] - d[1], c[2] - d[2]];
    return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  };
  const put = (i, j) => out.push(...at(i, j), ...normal(i, j), material);
  for (let i = 0; i < nu; i += 1) {
    for (let j = 0; j < nv; j += 1) { put(i, j); put(i + 1, j); put(i, j + 1); put(i, j + 1); put(i + 1, j); put(i + 1, j + 1); }
  }
}

function addTriangle(out, material, a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  for (const q of [a, b, c]) out.push(...q, ...n, material);
}

function addBox(out, material, [x0, x1], [y0, y1], [z0, z1]) {
  const c = (i) => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0];
  for (const [a, b, d, e] of [[4, 5, 6, 7], [0, 1, 4, 5], [3, 2, 7, 6], [2, 0, 6, 4], [1, 3, 5, 7]]) {
    addTriangle(out, material, c(a), c(b), c(d));
    addTriangle(out, material, c(d), c(b), c(e));
  }
}

const GROUND = 3.4;
const addGround = (out) => {
  const q = [[-GROUND, -GROUND, 0], [GROUND, -GROUND, 0], [-GROUND, GROUND, 0], [GROUND, GROUND, 0]];
  addTriangle(out, MAT.ground, q[0], q[1], q[2]);
  addTriangle(out, MAT.ground, q[2], q[1], q[3]);
};

/** Yarım kesit: 0 alt kenar, 1 omuz, üstte orta çizgi. Dönen değer [genişlik oranı, yükseklik oranı]. */
const SECTION = [[0.9, 0], [0.97, 0.1], [1, 0.32], [1, 0.55], [0.985, 0.74], [0.95, 0.88], [0.86, 0.965], [0.7, 0.99], [0.4, 1], [0, 1.005]];
function section(v) {
  const side = v < 0.5 ? 1 : -1;
  const t = (v < 0.5 ? v * 2 : (1 - v) * 2) * (SECTION.length - 1);
  const i = Math.min(SECTION.length - 2, Math.floor(t));
  return [side * lerp(SECTION[i][0], SECTION[i + 1][0], t - i), lerp(SECTION[i][1], SECTION[i + 1][1], t - i)];
}

function buildCar(b) {
  const out = [];
  addGround(out);
  const half = b.len / 2;
  const w = b.wid / 2;
  // Burun ve kuyruk üstten bakınca yuvarlaktır.
  const widthAt = (y) => {
    const e = Math.max(0, (Math.abs(y) - (half - 0.62)) / 0.62);
    return w * (1 - (y > 0 ? 0.2 : 0.12) * e ** 2.4);
  };
  const hull = (u, v) => {
    const s = u * 2 - 1;
    const y = half * Math.sign(s) * (1 - (1 - Math.abs(s)) ** 1.35);
    const cap = Math.min(1, (half - Math.abs(y)) / 0.09);
    const round = Math.sqrt(Math.max(0, 1 - (1 - cap) ** 2));
    const [sx, sz] = section(v);
    let top = profile(b.top, y);
    let x = sx * widthAt(y) * lerp(0.86, 1, round);
    const bottom = 0.24 + (1 - round) * 0.14;
    if (b.bed && y > b.bed[0] && y < b.bed[1] && Math.abs(sx) < 0.86) { top = 0.72; x = sx * w * 0.98; }
    return [x, y, lerp(bottom, lerp(bottom + 0.2, top, lerp(0.72, 1, round)), sz)];
  };
  addGrid(out, 72, 36, MAT.body, hull);
  // Ön ve arka tampon yüzü: uç kesit ortaya doğru hafif bombeyle kapanır.
  for (const end of [0, 1]) {
    addGrid(out, 5, 36, MAT.body, (u, v) => {
      const [x, y, z] = hull(end, v);
      return [x * (1 - u), y + (end ? 1 : -1) * 0.05 * Math.sin(u * Math.PI / 2), lerp(z, 0.44, u)];
    });
  }
  const [y0, y1, y2, y3] = b.glass;
  addGrid(out, 48, 32, MAT.cabin, (u, v) => {
    const y = lerp(y0, y3, u);
    const rise = y < y1 ? Math.sin(((y - y0) / (y1 - y0)) * Math.PI / 2) ** 0.85 : y > y2 ? Math.sin(((y3 - y) / (y3 - y2)) * Math.PI / 2) ** 0.95 : 1;
    const belt = profile(b.top, y) - 0.05;
    const [sx, sz] = section(v);
    const crown = b.roof - 0.02 * ((y - (y1 + y2) / 2) / (y2 - y1)) ** 2;
    const z = lerp(belt, Math.max(belt, lerp(belt, crown, rise)), sz);
    const lean = lerp(0.95, b.panel ? 0.86 : 0.76, Math.min(1, (z - belt) / Math.max(0.1, b.roof - belt)));
    return [Math.sign(sx) * Math.min(1, Math.abs(sx)) * widthAt(y) * lean, y, z];
  });
  const [ra, fa, r] = b.wheel;
  for (const y of [ra, fa]) {
    for (const side of [-1, 1]) {
      const x = side * (w - 0.09);
      addGrid(out, 28, 1, MAT.tyre, (u, v) => {
        const a = u * Math.PI * 2 * side;
        return [x + side * lerp(-0.14, 0.11, v), y + Math.cos(a) * r, r + Math.sin(a) * r];
      });
      addGrid(out, 28, 3, MAT.rim, (u, v) => {
        const a = u * Math.PI * 2 * side;
        return [x + side * 0.11, y + Math.cos(a) * r * (1 - v), r + Math.sin(a) * r * (1 - v)];
      });
    }
  }
  const mirrorY = y3 - 0.32;
  const belt = profile(b.top, mirrorY);
  for (const side of [-1, 1]) {
    const x = [side * (w - 0.02), side * (w + 0.17)].sort((p, q) => p - q);
    addBox(out, MAT.body, x, [mirrorY - 0.06, mirrorY + 0.09], [belt - 0.01, belt + 0.14]);
    if (b.rails) addBox(out, MAT.dark, [side * 0.66 - 0.025, side * 0.66 + 0.025], [y1 + 0.05, y2 - 0.1], [b.roof - 0.02, b.roof + 0.06]);
    if (b.wing) addBox(out, MAT.dark, [side * 0.6 - 0.03, side * 0.6 + 0.03], [-2.08, -1.94], [0.9, 1.1]);
  }
  if (b.wing) addBox(out, MAT.body, [-0.84, 0.84], [-2.18, -1.88], [1.09, 1.13]);
  return out;
}

function buildArrow() {
  const out = [];
  addGround(out);
  const shape = (k, z, dy) => [[0, 2.2 * k + dy, z], [1.6 * k, -1.7 * k + dy, z], [0, -0.85 * k + dy, z], [-1.6 * k, -1.7 * k + dy, z]];
  const fan = (material, ring, peak) => ring.forEach((q, i) => addTriangle(out, material, peak, ring[(i + 1) % 4], q));
  const walls = (material, a, b) => a.forEach((q, i) => {
    const n = (i + 1) % 4;
    addTriangle(out, material, b[i], b[n], q);
    addTriangle(out, material, b[n], a[n], q);
  });
  const base = shape(1.2, 0.3, 0);
  walls(MAT.white, base, shape(1.2, 0.05, 0));
  fan(MAT.white, base, [0, 0, 0.3]);
  walls(MAT.arrow, shape(0.96, 0.62, 0), shape(1, 0.3, 0));
  fan(MAT.arrow, shape(0.96, 0.62, 0), [0, -0.1, 1.05]);
  return out;
}

function buildDot() {
  const out = [];
  addGround(out);
  const dome = (material, radius, height, z) => addGrid(out, 40, 12, material, (u, v) => {
    const a = u * Math.PI * 2;
    const q = v * Math.PI / 2;
    return [Math.cos(a) * radius * Math.cos(q), Math.sin(a) * radius * Math.cos(q), z + Math.sin(q) * height];
  });
  dome(MAT.white, 1.5, 0.3, 0.1);
  dome(MAT.arrow, 1.15, 0.75, 0.2);
  return out;
}

const VERTEX = `
attribute vec3 p; attribute vec3 n; attribute float m;
uniform vec2 view; uniform vec2 turn; uniform vec3 scale;
varying vec3 P; varying vec3 N; varying vec3 V; varying float M;
vec3 look(vec3 q) {
  vec3 r = vec3(q.x * turn.y + q.y * turn.x, q.y * turn.y - q.x * turn.x, q.z);
  return vec3(r.x, r.y * view.y + r.z * view.x, r.z * view.y - r.y * view.x);
}
void main() {
  P = p; N = n; M = m; V = look(normalize(n));
  vec3 q = look(p);
  gl_Position = vec4(q.x * scale.x, (q.y - scale.z) * scale.y, -q.z * 0.1, 1.0);
}`;

const FRAGMENT = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec3 P; varying vec3 N; varying vec3 V; varying float M;
uniform vec3 paint; uniform vec4 glass; uniform vec4 size; uniform vec4 wheel; uniform vec4 bed; uniform float soft;
float box(vec2 q, vec2 b, float r) { vec2 d = abs(q) - b + r; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r; }
float inside(float v, float a, float b) { return smoothstep(a - soft, a + soft, v) * (1.0 - smoothstep(b - soft, b + soft, v)); }
void main() {
  if (M > 3.5 && M < 4.5) {
    float d = box(P.xy, size.xy * 0.5, 0.45);
    float shadow = 0.62 * (1.0 - smoothstep(-0.5, 0.6, d));
    float halo = 0.14 * (1.0 - smoothstep(3.05, 3.3, length(P.xy)));
    float a = shadow + halo * (1.0 - shadow);
    gl_FragColor = vec4(vec3(0.24, 0.58, 1.0) * halo * (1.0 - shadow), a);
    return;
  }
  vec3 v = normalize(V);
  vec3 n = normalize(N);
  if (v.z < 0.0) { v = -v; n = -n; }
  vec3 c = paint; float gloss = 1.0; vec3 glow = vec3(0.0);
  float ax = abs(P.x);
  if (M < 0.5) {
    // Gövde: çamurluk boşluğu, etek, kapı çizgileri, far, stop, plaka, ızgara
    float side = smoothstep(0.35, 0.6, abs(n.x));
    float arch = min(length(vec2(P.y - wheel.x, P.z - wheel.z)), length(vec2(P.y - wheel.y, P.z - wheel.z)));
    float dark = side * (1.0 - smoothstep(wheel.z + 0.06 - soft, wheel.z + 0.06 + soft, arch));
    dark = max(dark, 1.0 - smoothstep(0.34 - soft, 0.34 + soft, P.z));
    float door = min(min(abs(P.y - glass.w + 0.12), abs(P.y - mix(glass.w, glass.x, 0.46))), abs(P.y - mix(glass.w, glass.x, 0.84)));
    c *= 1.0 - 0.45 * side * (1.0 - smoothstep(0.0, 0.03 + soft, door)) * step(0.4, P.z);
    float nose = P.y - size.y * 0.5;
    float tail = P.y + size.y * 0.5;
    float lampZ = size.w;
    float front = smoothstep(-0.42, -0.3, nose) * inside(P.z, lampZ - 0.2, lampZ + 0.02) * inside(ax, size.x * 0.25, size.x * 0.6);
    float grill = smoothstep(-0.16, -0.1, nose) * inside(P.z, 0.36, lampZ - 0.22) * (1.0 - smoothstep(size.x * 0.3, size.x * 0.32, ax));
    float rear = (1.0 - smoothstep(0.16, 0.26, tail)) * inside(P.z, size.z - 0.27, size.z - 0.07) * inside(ax, size.x * 0.24, size.x * 0.6);
    float strip = (1.0 - smoothstep(0.1, 0.14, tail)) * inside(P.z, size.z - 0.19, size.z - 0.15) * step(ax, size.x * 0.4);
    float plate = (1.0 - smoothstep(0.1, 0.16, tail)) * inside(P.z, 0.55, 0.69) * (1.0 - smoothstep(0.25, 0.27, ax));
    if (bed.y > bed.x) dark = max(dark, inside(P.y, bed.x, bed.y) * (1.0 - smoothstep(0.98, 1.06, P.z)) * step(ax, size.x * 0.46) * (1.0 - side * step(size.x * 0.44, ax)));
    c = mix(c, vec3(0.035), max(dark, grill)); gloss *= 1.0 - max(dark, grill * 0.6);
    c = mix(c, vec3(0.85, 0.92, 1.0), front); glow += vec3(0.5, 0.55, 0.6) * front;
    c = mix(c, vec3(0.75, 0.02, 0.03), max(rear, strip)); glow += vec3(0.55, 0.02, 0.02) * max(rear, strip);
    c = mix(c, vec3(0.92), plate);
  } else if (M < 1.5) {
    // Kabin: tavan boyalı, kalanı cam; direkler boya renginde
    float roof = smoothstep(0.86 - soft * 0.6, 0.86 + soft * 0.6, n.z) * inside(P.y, glass.y - 0.12, glass.z + 0.1);
    float side = smoothstep(0.45, 0.6, abs(n.x));
    float pillar = side * max(1.0 - smoothstep(0.035, 0.035 + soft * 1.5, abs(P.y - mix(glass.w, glass.x, 0.46))), 1.0 - smoothstep(0.05, 0.05 + soft * 1.5, abs(P.y - mix(glass.w, glass.x, 0.8))));
    float panel = bed.z * side * (1.0 - smoothstep(glass.z - 1.0 - soft, glass.z - 1.0 + soft, P.y));
    float body = clamp(roof + pillar + panel, 0.0, 1.0);
    c = mix(vec3(0.03, 0.045, 0.06), c, body); gloss = mix(1.9, 1.0, body);
  } else if (M < 2.5) { c = vec3(0.03); gloss = 0.15; }
  else if (M < 3.5) {
    float r = length(vec2(P.y - (P.y < 0.0 ? wheel.x : wheel.y), P.z - wheel.z)) / wheel.z;
    float a = atan(P.z - wheel.z, P.y - (P.y < 0.0 ? wheel.x : wheel.y));
    float spoke = smoothstep(0.0, 0.5, cos(a * 5.0) + 0.25) * step(0.2, r) ;
    c = mix(vec3(0.05), vec3(0.62, 0.65, 0.7), r > 0.7 ? 0.0 : max(max(spoke, step(r, 0.2)), step(0.62, r))); gloss = r > 0.7 ? 0.1 : 0.7;
  } else if (M < 5.5) { c = vec3(0.05); gloss = 0.5; }
  else if (M < 6.5) { gloss = 0.7; }
  else { c = vec3(0.97); gloss = 0.2; }
  // Işık izleyiciye göre sabittir (sol üst): araç hangi yöne dönerse dönsün aynı güzellikte aydınlanır.
  vec3 sun = normalize(vec3(-0.45, 0.62, 0.64));
  float diffuse = max(dot(v, sun), 0.0);
  float sky = 0.5 + 0.5 * n.z;
  vec3 color = c * (0.34 + 0.3 * sky + 0.55 * diffuse);
  vec3 r = reflect(vec3(0.0, 0.0, -1.0), v);
  float horizon = smoothstep(-0.1, 0.55, r.y);
  float fresnel = 0.05 + 0.5 * pow(1.0 - v.z, 3.0);
  color += gloss * (fresnel * mix(vec3(0.12, 0.13, 0.15), vec3(0.8, 0.9, 1.0), horizon) + vec3(0.7) * pow(max(dot(r, sun), 0.0), 42.0) + vec3(0.1) * pow(max(dot(r, sun), 0.0), 6.0));
  gl_FragColor = vec4(color + glow, 1.0);
}`;

/** @type {{gl: WebGLRenderingContext, program: WebGLProgram, uniforms: Record<string, WebGLUniformLocation>, meshes: Map<string, {buffer: WebGLBuffer, count: number}>}|null} */
let engine = null;
let failed = false;

function getEngine() {
  if (engine || failed) return engine;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL yok');
    canvas.addEventListener('webglcontextlost', () => { engine = null; });
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || 'gölgelendirici');
      gl.attachShader(program, shader);
    }
    ['p', 'n', 'm'].forEach((name, i) => gl.bindAttribLocation(program, i, name));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'program');
    const uniforms = Object.fromEntries(['view', 'turn', 'scale', 'paint', 'glass', 'size', 'wheel', 'bed', 'soft'].map((name) => [name, gl.getUniformLocation(program, name)]));
    engine = { gl, program, uniforms, meshes: new Map() };
  } catch (error) {
    failed = true;
    logWarn('vehicle-3d', '3B araç çizilemiyor, düz gösterge kullanılacak', error);
  }
  return engine;
}

function getMesh({ gl, meshes }, shape) {
  if (!meshes.has(shape)) {
    const data = new Float32Array(shape === 'arrow' ? buildArrow() : shape === 'dot' ? buildDot() : buildCar(BODIES[shape]));
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    meshes.set(shape, { buffer, count: data.length / 7 });
  }
  return meshes.get(shape);
}

/** WebGL olmayan cihaz için düz ok. */
function drawFlat(canvas, color, bearing) {
  const c = canvas.getContext('2d');
  const s = canvas.width / 2;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, canvas.width, canvas.height);
  c.translate(s, s);
  c.rotate((bearing * Math.PI) / 180);
  c.beginPath();
  [[0, -0.55], [0.4, 0.45], [0, 0.22], [-0.4, 0.45]].forEach(([x, y]) => c.lineTo(x * s, y * s));
  c.closePath();
  Object.assign(c, { fillStyle: color, strokeStyle: '#fff', lineWidth: s * 0.08, lineJoin: 'round' });
  c.stroke();
  c.fill();
}

/**
 * Aracı tuvale çizer.
 * @param {HTMLCanvasElement} canvas
 * @param {{shape: string, color: string, pitch: number, bearing: number, zoom?: number, ground?: boolean}} options - pitch: haritanın eğimi; bearing: ekranın üstüne göre aracın yönü (derece).
 */
export function drawVehicle(canvas, { shape, color, pitch, bearing, zoom = 1, ground = true }) {
  const hex = (VEHICLE_COLORS.find(([key]) => key === color) ?? VEHICLE_COLORS[0])[2];
  const e = getEngine();
  if (!e) { drawFlat(canvas, hex, bearing); return; }
  const { gl, program, uniforms } = e;
  const { width, height } = canvas;
  if (gl.canvas.width !== width || gl.canvas.height !== height) Object.assign(gl.canvas, { width, height });
  const mesh = getMesh(e, shape);
  const b = BODIES[shape] ?? { len: 2.4, wid: 1.8, top: [[0, 1]], glass: [0, 0, 0, 0], wheel: [9, 9, 0.1] };
  gl.viewport(0, 0, width, height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
  [[0, 3, 0], [1, 3, 12], [2, 1, 24]].forEach(([index, count, offset]) => {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, count, gl.FLOAT, false, 28, offset);
  });
  const rad = Math.PI / 180;
  const scale = zoom / GROUND;
  gl.uniform2f(uniforms.view, Math.sin(pitch * rad), Math.cos(pitch * rad));
  gl.uniform2f(uniforms.turn, Math.sin(bearing * rad), Math.cos(bearing * rad));
  // Zeminsiz önizlemede araç, yüksekliğinin ortasından ortalanır.
  gl.uniform3f(uniforms.scale, scale, (scale * width) / height, ground ? 0 : 0.75 * Math.sin(pitch * rad));
  gl.uniform1f(uniforms.soft, Math.min(0.05, 2 / (width * scale)));
  gl.uniform3f(uniforms.paint, ...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));
  gl.uniform4f(uniforms.glass, ...b.glass);
  gl.uniform4f(uniforms.size, b.wid, b.len, b.top[1]?.[1] ?? 1, b.top[b.top.length - 2]?.[1] ?? 1);
  gl.uniform4f(uniforms.wheel, ...b.wheel, 0);
  gl.uniform4f(uniforms.bed, ...(b.bed ?? [0, 0]), b.panel ?? 0, 0);
  const skip = ground ? 0 : 6; // ilk iki üçgen gölge ve haledir
  gl.drawArrays(gl.TRIANGLES, skip, mesh.count - skip);
  const c = canvas.getContext('2d');
  c.clearRect(0, 0, width, height);
  c.drawImage(gl.canvas, 0, 0);
}
