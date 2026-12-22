/**
 * speed-colors.js
 * Hız → renk eşlemesi; yolculuk haritası, hız grafiği ve renk açıklaması aynı listeyi kullanır (soğuk: yavaş, sıcak: hızlı).
 */

export const SPEED_BANDS = [
  { below: 5, color: '#8d99ae', label: 'Durma' },
  { below: 30, color: '#3b82f6', label: '5-30' },
  { below: 50, color: '#06b6d4', label: '30-50' },
  { below: 70, color: '#22c55e', label: '50-70' },
  { below: 90, color: '#facc15', label: '70-90' },
  { below: 110, color: '#f97316', label: '90-110' },
  { below: Infinity, color: '#ef4444', label: '110+' },
];

/** @param {number|null|undefined} kmh */
export function colorForSpeed(kmh) {
  return SPEED_BANDS.find((b) => (kmh ?? 0) < b.below).color;
}
