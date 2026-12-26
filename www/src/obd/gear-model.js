/**
 * gear-model.js
 * ---------------------------------------------------------------------------
 * Motor devri ve hızdan VİTES hesabı (saf hesap; veri okuma, ses ve ekran burada değildir).
 *
 * Her viteste devir/hız oranı sabittir ama araçtan araca değişir. GearModel, sürüş sırasında oranın sabit
 * kaldığı anları biriktirir, yoğunlaşan oranları bulur ve bunları vites numaralarına eşler: tipik bir
 * şanzımanın vites aralıklarına en iyi uyan numaralandırma seçilir. Bu yüzden araç bilgisi girilmesi gerekmez.
 * ---------------------------------------------------------------------------
 */

const BIN = 0.012;
const LOG_MIN = Math.log(10);
const BIN_COUNT = 270;
/** Tipik manuel şanzımanda 1-6. vites devir/hız oranı (dev/dk ÷ km/sa). Araçlar buna göre topluca kayar. */
const TYPICAL = [122, 66, 44, 32.5, 26, 21.5].map(Math.log);
const MAX_GEARS = TYPICAL.length;
const MIN_CLUSTER_S = 6;
const MIN_TOTAL_S = 60;
/** Eski veri zamanla unutulur (lastik/araç değişimi). */
const MAX_TOTAL_S = 3600;

export class GearModel {
  /** @param {{bins?: number[], maxGears?: number}} [saved] */
  constructor({ bins = null, maxGears = MAX_GEARS } = {}) {
    this.bins = Array.isArray(bins) && bins.length === BIN_COUNT ? [...bins] : new Array(BIN_COUNT).fill(0);
    this.maxGears = maxGears;
    this.window = [];
    this.recent = [];
    this.stable = null;
    this.refit();
  }

  get totalSeconds() { return this.bins.reduce((a, b) => a + b, 0); }

  /** Vites numaraları güvenle bilinecek kadar öğrenildi mi? */
  get ready() { return this.learned >= 3 && this.totalSeconds >= MIN_TOTAL_S; }

  /** 0-1 arası öğrenme ilerlemesi (ekranda göstermek için). */
  get progress() { return this.ready ? 1 : Math.min(0.99, (Math.min(1, this.totalSeconds / MIN_TOTAL_S) + Math.min(1, this.learned / 3)) / 2); }

  /**
   * Yeni devir/hız ölçümü. Oran bir süredir sabitse öğrenir.
   * @param {number} rpm
   * @param {number} speed - km/sa
   * @param {number} at - ms
   */
  add(rpm, speed, at) {
    const last = this.window[this.window.length - 1];
    if (speed < 7 || rpm < 600 || (last && at - last.at > 1500)) this.window = [];
    if (speed < 7 || rpm < 600) { this.recent = []; this.stable = null; return; }
    const sample = { at, speed, rpm, log: Math.log(rpm / speed) };
    this.window.push(sample);
    const span = speed < 25 ? 1000 : 1800;
    while (this.window.length > 2 && at - this.window[1].at >= span) this.window.shift();
    const logs = this.window.map((s) => s.log);
    // Hız tam sayı geldiğinden düşük hızda oran doğal olarak oynar.
    const tolerance = 0.03 + 1.1 / speed;
    const steady = at - this.window[0].at >= span && Math.max(...logs) - Math.min(...logs) <= tolerance;
    // Rölantiye yakın devirde debriyaja basılı/boşta süzülme olabilir: oradan öğrenilmez.
    if (!steady || rpm < 1100 || !last) return;
    const bin = Math.round((logs.reduce((a, b) => a + b, 0) / logs.length - LOG_MIN) / BIN);
    if (bin < 0 || bin >= BIN_COUNT) return;
    this.bins[bin] += Math.min(0.5, (at - last.at) / 1000);
    this.pending = (this.pending ?? 0) + 1;
    if (this.pending >= 20) {
      this.pending = 0;
      if (this.totalSeconds > MAX_TOTAL_S) this.bins = this.bins.map((v) => v / 2);
      this.refit();
    }
  }

  /** Biriken oranlardaki yoğunlaşmalar: [{log, mass}], büyük orandan (1. vites) küçüğe. */
  clusters() {
    const smooth = this.bins.map((_, i) => {
      let sum = 0;
      for (let k = -3; k <= 3; k++) sum += (this.bins[i + k] ?? 0) * (4 - Math.abs(k));
      return sum;
    });
    const order = smooth.map((v, i) => [v, i]).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0]);
    const taken = [];
    for (const [, i] of order) {
      if (taken.some((c) => Math.abs(c.i - i) * BIN < 0.1)) continue;
      let mass = 0;
      let sum = 0;
      for (let k = i - 4; k <= i + 4; k++) { const w = this.bins[k] ?? 0; mass += w; sum += w * k; }
      taken.push({ i, mass, log: LOG_MIN + (sum / (mass || 1)) * BIN });
      if (taken.length >= 9) break;
    }
    return taken.filter((c) => c.mass >= MIN_CLUSTER_S).sort((a, b) => b.log - a.log);
  }

  /** Yoğunlaşmaları vites numaralarına eşler; numaralandırmaların hepsi denenir, en olası olan seçilir. */
  refit() {
    const clusters = this.clusters();
    let best = { cost: Infinity, picks: [] };
    const walk = (index, gear, picks, dropCost) => {
      if (index === clusters.length) {
        if (!picks.length) return;
        const residual = picks.map(([c, g]) => clusters[c].log - TYPICAL[g - 1]);
        const offset = residual.reduce((a, b) => a + b, 0) / residual.length;
        let cost = dropCost + (offset / 0.15) ** 2 / 2;
        for (const r of residual) cost += ((r - offset) / 0.07) ** 2 / 2;
        const seen = picks.map(([, g]) => g);
        cost += (Math.max(...seen) - seen.length) * 0.7; // hiç kullanılmamış görünen vites
        if (cost < best.cost) best = { cost, picks };
        return;
      }
      walk(index + 1, gear, picks, dropCost + 4 + Math.log(clusters[index].mass / MIN_CLUSTER_S));
      for (let g = gear + 1; g <= this.maxGears; g++) walk(index + 1, g, [...picks, [index, g]], dropCost);
    };
    walk(0, 0, [], 0);
    this.gears = new Map(best.picks.map(([c, g]) => [g, clusters[c].log]));
    /** Gerçekten ölçülmüş vites sayısı. */
    this.learned = this.gears.size;
    // Az kullanıldığı için öğrenilmemiş aradaki vites komşularından hesaplanır; yoksa 3'ten 5'e atlanırdı.
    const known = [...this.gears.keys()].sort((a, b) => a - b);
    for (let i = 1; i < known.length; i++) {
      const [lo, hi] = [known[i - 1], known[i]];
      for (let g = lo + 1; g < hi; g++) {
        const share = (TYPICAL[lo - 1] - TYPICAL[g - 1]) / (TYPICAL[lo - 1] - TYPICAL[hi - 1]);
        this.gears.set(g, this.gears.get(lo) + (this.gears.get(hi) - this.gears.get(lo)) * share);
      }
    }
  }

  /**
   * Şu anki vites; debriyaj, boş vites ve geçiş sırasında null.
   * @param {number} rpm
   * @param {number} speed
   * @param {number} at - ms
   * @returns {number|null}
   */
  detect(rpm, speed, at) {
    if (speed < 7 || rpm < 600 || !this.ready) { this.recent = []; this.stable = null; return null; }
    const log = Math.log(rpm / speed);
    let gear = null;
    let bestD = 0.055 + 0.5 / speed;
    for (const [g, l] of this.gears) { const d = Math.abs(l - log); if (d < bestD) { bestD = d; gear = g; } }
    this.recent.push({ at, gear });
    while (this.recent.length && at - this.recent[0].at > 3500) this.recent.shift();
    // Rölantiye yakınken oran tesadüfen tutabilir (debriyaja basıp süzülme): daha uzun süre sabit kalması istenir.
    const need = rpm < 1000 ? 3000 : 500;
    const held = [...this.recent].reverse();
    let since = at;
    for (const r of held) { if (r.gear !== gear) break; since = r.at; }
    if (gear !== null && at - since >= need) this.stable = gear;
    if (gear === this.stable) this.stableAt = at;
    else if (at - (this.stableAt ?? 0) >= 500) this.stable = null; // vites oranından çıktı: debriyaj ya da geçiş
    return this.stable;
  }

  /** Bir viteste verilen hızdaki motor devri (vites öğrenilmemişse null). */
  rpmIn(gear, speed) {
    const log = this.gears.get(gear);
    return log === undefined ? null : Math.exp(log) * speed;
  }

  toJSON() { return { bins: this.bins.map((v) => Math.round(v * 10) / 10) }; }
}

/**
 * Yakıta göre devir eşikleri (dizel düşük devirde daha güçlüdür).
 * up: hafif ve tam yükte vites artırma devri; upLands: yeni viteste kalması gereken en düşük devir;
 * lugging: gaza basılıyken ve basılmıyorken "çok düşük" devir; strained: yokuşta güç yetmeyince düşürme sınırı;
 * downLands: düşürülünce varılmak istenen devir; downMax: düşürmenin çıkaracağı en yüksek devir.
 */
const LIMITS = {
  petrol: { up: [2200, 3100], upLands: 1600, lugging: [1450, 1200], strained: 2500, downLands: 1550, downMax: 3800 },
  diesel: { up: [1850, 2600], upLands: 1350, lugging: [1250, 1050], strained: 2000, downLands: 1350, downMax: 3200 },
};
/** 5. ve 6. vitese geçiş bu kadar daha yüksek devirde önerilir: üst viteslerde erken artırınca araç bayılıyor. */
const TOP_GEAR_EXTRA_RPM = 350;
/** Gaza basıldığının göstergesi (motor yükü %). */
const THROTTLE_LOAD = 35;

/**
 * O an için vites önerisi. Artırma devri yüke göre kayar: sakin sürüşte erken, güçlü hızlanmada geç. Hep BİR sonraki
 * vites önerilir (3 -> 4 -> 5).
 * @param {{model: GearModel, gear: number|null, rpm: number, speed: number, load: number|null, accel: number, diesel: boolean}} s
 *   accel: km/sa / sn; load: motor yükü %, okunamıyorsa null
 * @returns {{type: 'up'|'down', gear: number, holdMs: number}|null} holdMs: söylenmeden önce geçerli kalması gereken süre
 */
export function adviseGear({ model, gear, rpm, speed, load, accel, diesel }) {
  if (gear === null) return null;
  const lim = diesel ? LIMITS.diesel : LIMITS.petrol;
  // Yük okunamıyorsa hızlanmadan kestirilir.
  const effort = Math.min(1, Math.max(0, load === null ? accel / 4 : (load - 40) / 45));
  const uphill = load !== null && load >= 70 && accel < 0.5; // çok gaz, hızlanma yok: yokuş ya da ağır yük

  const upFrom = lim.up[0] + (lim.up[1] - lim.up[0]) * effort + (gear >= 4 ? TOP_GEAR_EXTRA_RPM : 0);
  const next = model.rpmIn(gear + 1, speed);
  if (next !== null && rpm >= upFrom && next >= lim.upLands && accel > -1 && !uphill) {
    return { type: 'up', gear: gear + 1, holdMs: rpm > upFrom + 500 ? 500 : 1200 };
  }

  if (gear <= 2) return null;
  const throttle = load === null ? accel > -0.5 : load >= THROTTLE_LOAD;
  const lugging = throttle ? rpm < lim.lugging[0] : rpm < lim.lugging[1] && accel > -2.5; // frenle duran araçta söylenmez
  const strained = uphill && rpm < lim.strained;
  if (lugging || strained) {
    const lower = [...model.gears.keys()].filter((g) => g < gear && g >= 2).sort((a, b) => b - a);
    const target = lower.find((g) => model.rpmIn(g, speed) >= Math.max(lim.downLands, strained ? rpm * 1.15 : 0)) ?? lower[lower.length - 1];
    if (target && model.rpmIn(target, speed) < lim.downMax) return { type: 'down', gear: target, holdMs: strained ? 1500 : 1000 };
  }
  return null;
}
