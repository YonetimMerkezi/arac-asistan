/**
 * trip-stats.js
 * Molasız (sürüş) süresi: araç en az 3 dakika aynı yerde kaldıysa mola sayılır (ışık ve trafik beklemesi sayılmaz).
 */

import { haversineDistanceKm } from './geo-utils.js';

const BREAK_MS = 3 * 60 * 1000;
const BREAK_RADIUS_KM = 0.06;

/** Uzun süre nokta gelmeyip araç neredeyse yer değiştirmediyse (park, kontak kapalı) orası da moladır. */
const parkedGap = (a, b) => {
  const ms = b.recorded_at - a.recorded_at;
  return ms >= BREAK_MS && haversineDistanceKm(a.latitude, a.longitude, b.latitude, b.longitude) / (ms / 3600000) < 3;
};

/** Mola süresi (ms). Konum gelmeyen ama aracın yer değiştirmediği aralıklar (kontak kapalı) da moladır. */
export function breakMs(points, startTime, endTime) {
  if (!points.length) return 0;
  let total = 0;
  const count = (ms) => { if (ms >= BREAK_MS) total += ms; };
  count(points[0].recorded_at - startTime);
  let i = 0;
  while (i < points.length - 1) {
    let j = i;
    while (j + 1 < points.length
      && (parkedGap(points[j], points[j + 1]) || haversineDistanceKm(points[i].latitude, points[i].longitude, points[j + 1].latitude, points[j + 1].longitude) < BREAK_RADIUS_KM)) j += 1;
    const ms = points[j].recorded_at - points[i].recorded_at;
    if (ms >= BREAK_MS) { total += ms; i = j; } else i += 1;
  }
  count(endTime - points[points.length - 1].recorded_at);
  return total;
}

/** @returns {number} saniye */
export function movingSeconds(points, startTime, endTime) {
  return Math.max(0, Math.round((endTime - startTime - breakMs(points, startTime, endTime)) / 1000));
}
