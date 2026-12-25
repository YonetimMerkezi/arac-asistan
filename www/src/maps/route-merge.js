/**
 * route-merge.js
 * ---------------------------------------------------------------------------
 * Rota servisinin (TomTom/Google) yol ağında eksik olan yeni yol ve kavşakları OpenStreetMap ile tamamlar. İki rota
 * bölüm bölüm karşılaştırılır: ayrıldıkları yerde OpenStreetMap daha kısa ve daha yavaş olmayan bir yoldan geçiyorsa o
 * bölüm alınır. Rotanın kalanı ile trafik, limit ve şerit bilgisi korunur.
 * ---------------------------------------------------------------------------
 */

import { haversineDistanceKm } from '../trip/geo-utils.js';

/** İki rota bu kadar yakın ve aynı yönde ise aynı yoldadır (m). */
const JOIN_M = 35;
/** En az bu kadar (m) kısalmıyorsa bölüm olduğu gibi kalır. */
const MIN_GAIN_M = 250;
/** Kısa olan bölüm öbüründen en çok bu kadar yavaş olabilir. */
const MAX_SLOWER = 1.1;
const STEP_M = 40;

const meters = (a, b) => haversineDistanceKm(a[0], a[1], b[0], b[1]) * 1000;
const bearing = (a, b) => ((Math.atan2((b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180), b[0] - a[0]) * 180) / Math.PI + 360) % 360;
const turn = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

function measure(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i += 1) cum[i] = cum[i - 1] + meters(coords[i - 1], coords[i]);
  return cum;
}

/** Rota boyunca eşit aralıklı noktalar: {p, dir, at, i}; i: noktanın bulunduğu parça. */
function sample(coords, cum) {
  const out = [];
  let i = 0;
  for (let at = 0; at < cum[cum.length - 1]; at += STEP_M) {
    while (i < cum.length - 2 && cum[i + 1] <= at) i += 1;
    const t = (at - cum[i]) / (cum[i + 1] - cum[i] || 1);
    const [a, b] = [coords[i], coords[i + 1]];
    out.push({ p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: bearing(a, b), at, i });
  }
  return out;
}

/** İki rotanın aynı yolda olduğu yerler, sırayla: {r, d} (r: servis rotasındaki, d: OpenStreetMap rotasındaki örnek). */
function commonPoints(samples, others) {
  const out = [];
  let from = 0;
  for (const r of samples) {
    for (let k = from; k < others.length; k += 1) {
      const d = others[k];
      if (Math.abs(d.p[0] - r.p[0]) > 0.0004 || Math.abs(d.p[1] - r.p[1]) > 0.0006) continue;
      if (turn(r.dir, d.dir) < 40 && meters(r.p, d.p) < JOIN_M) { out.push({ r, d }); from = k; break; }
    }
  }
  return out;
}

/** OpenStreetMap rotasının verilen iki noktası arasındaki süre (sn). */
function secondsBetween(direct, fromM, toM) {
  const at = (m) => {
    const marks = direct.times;
    const k = marks.findIndex((x) => x.at >= m);
    if (k <= 0) return k < 0 ? marks[marks.length - 1].sec : marks[0].sec;
    const [a, b] = [marks[k - 1], marks[k]];
    return a.sec + ((b.sec - a.sec) * (m - a.at)) / (b.at - a.at || 1);
  };
  return at(toM) - at(fromM);
}

/**
 * @param {import('./route-service.js').RouteResult} route
 * @param {import('./route-service.js').RouteResult & {times: {at: number, sec: number}[]}} direct - aynı uçlar için OpenStreetMap rotası
 * @returns {{route: import('./route-service.js').RouteResult, savedM: number}} değişecek yer yoksa route'un kendisi
 */
export function shortenWithOsm(route, direct) {
  const cum = measure(route.coordinates);
  const samples = sample(route.coordinates, cum);
  const others = sample(direct.coordinates, measure(direct.coordinates));
  if (samples.length < 3 || others.length < 3) return { route, savedM: 0 };
  const start = { r: samples[0], d: others[0] };
  const end = { r: samples[samples.length - 1], d: others[others.length - 1] };
  const marks = [start, ...commonPoints(samples, others), end];
  const secPerM = (route.durationMinutes * 60) / (cum[cum.length - 1] || 1);

  let result = route;
  let savedM = 0;
  // Sondan başa: öndeki bölümlerin yerleri kaymasın.
  for (let k = marks.length - 1; k > 0; k -= 1) {
    const [a, b] = [marks[k - 1], marks[k]];
    const long = b.r.at - a.r.at;
    const short = b.d.at - a.d.at;
    if (short < 0 || long - short < MIN_GAIN_M) continue;
    const seconds = secondsBetween(direct, a.d.at, b.d.at);
    if (seconds > long * secPerM * MAX_SLOWER) continue;
    result = splice(result, direct, a, b, long - short, long * secPerM - seconds);
    savedM += long - short;
  }
  return { route: result, savedM };
}

function splice(route, direct, a, b, gainM, gainSec) {
  const middle = [a.d.p, ...direct.coordinates.slice(a.d.i + 1, b.d.i + 1), b.d.p];
  const head = route.coordinates.slice(0, a.r.i + 1);
  const tail = route.coordinates.slice(b.r.i + 1);
  const shift = head.length + middle.length - (b.r.i + 1);
  const sections = (list) => (list ?? []).flatMap((s) => {
    if (s.to <= a.r.i) return [s];
    if (s.from >= b.r.i + 1) return [{ ...s, from: s.from + shift, to: s.to + shift }];
    const parts = [];
    if (s.from < a.r.i) parts.push({ ...s, to: a.r.i });
    if (s.to > b.r.i + 1) parts.push({ ...s, from: b.r.i + 1 + shift, to: s.to + shift });
    return parts;
  });
  return {
    ...route,
    coordinates: [...head, ...middle, ...tail],
    distanceKm: route.distanceKm - gainM / 1000,
    durationMinutes: Math.max(1, route.durationMinutes - gainSec / 60),
    steps: [...stepsBetween(route, -1, a.r.at), ...stepsBetween(direct, a.d.at, b.d.at).filter((s) => !/yola çıkın|hedefe ulaştınız/i.test(s.instruction)), ...stepsBetween(route, b.r.at, Infinity)],
    limits: sections(route.limits),
    lanes: sections(route.lanes),
    traffic: sections(route.traffic),
  };
}

/** Rotanın verilen mesafe aralığındaki talimatları. Aynı yerden iki kez geçilebildiğinden yerleri sırayla aranır. */
function stepsBetween(route, fromM, toM) {
  const samples = sample(route.coordinates, measure(route.coordinates));
  const end = samples.length - 1;
  let k = 0;
  return (route.steps ?? []).filter((step, index) => {
    if (index === route.steps.length - 1) return toM === Infinity;
    let best = { dist: Infinity, k };
    for (let n = k; n <= end; n += 1) {
      const dist = meters(step.location, samples[n].p);
      if (dist < best.dist) best = { dist, k: n };
      else if (best.dist < STEP_M && dist > best.dist + 60) break;
    }
    k = best.k;
    return samples[k].at > fromM && samples[k].at <= toM;
  });
}
