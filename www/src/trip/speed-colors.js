/**
 * speed-colors.js
 * Hız → renk eşlemesi; yolculuk haritası, hız grafiği ve renk açıklaması aynı listeyi kullanır (soğuk: yavaş, sıcak:
 * hızlı). Renkler duraklar arasında yumuşak geçişlidir.
 */

export const SPEED_STOPS = [
  [0, '#8d99ae'], [15, '#3b82f6'], [40, '#06b6d4'], [60, '#22c55e'], [80, '#facc15'], [100, '#f97316'], [125, '#ef4444'],
];
const TOP = SPEED_STOPS[SPEED_STOPS.length - 1][0];
/** Harita çizgisinde komşu parçalar birleşebilsin diye hız bu basamağa yuvarlanır (göz ayırt etmez). */
const STEP = 2.5;

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** @param {number|null|undefined} kmh @returns {string} #rrggbb */
export function colorForSpeed(kmh) {
  const v = Math.min(TOP, Math.max(0, Math.round((kmh ?? 0) / STEP) * STEP));
  const i = Math.max(1, SPEED_STOPS.findIndex(([at]) => v <= at));
  const [[from, a], [to, b]] = [SPEED_STOPS[i - 1], SPEED_STOPS[i]];
  const t = (v - from) / (to - from);
  const other = rgb(b);
  return `#${rgb(a).map((c, k) => Math.round(c + (other[k] - c) * t).toString(16).padStart(2, '0')).join('')}`;
}

/** Renk açıklamasının geçişli şeridi (CSS). */
export const speedGradientCss = () => `linear-gradient(90deg, ${SPEED_STOPS.map(([at, c]) => `${c} ${Math.round((at / TOP) * 100)}%`).join(', ')})`;

/** "Süre hangi hızda geçti" dökümünün aralıkları. */
export const SPEED_BANDS = [
  { below: 5, label: 'Durma', mid: 0 },
  { below: 30, label: '5-30', mid: 18 },
  { below: 50, label: '30-50', mid: 40 },
  { below: 70, label: '50-70', mid: 60 },
  { below: 90, label: '70-90', mid: 80 },
  { below: 110, label: '90-110', mid: 100 },
  { below: Infinity, label: '110+', mid: 125 },
].map((band) => ({ ...band, color: colorForSpeed(band.mid) }));
