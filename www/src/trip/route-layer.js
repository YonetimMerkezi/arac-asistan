/**
 * route-layer.js
 * Yolculuk rotasını hıza göre yumuşak renk geçişli çizer (ayrıntı haritası ve canlı harita).
 */

import { colorForSpeed } from './speed-colors.js';

/** Tek GPS okumasındaki sıçrama renge yansımasın diye hız komşularıyla ortalanır. */
const smoothed = (points) => points.map((p, i) => {
  const near = [points[i - 1], p, points[i + 1]].filter(Boolean);
  return near.reduce((sum, x) => sum + (x.speed_kmh ?? 0), 0) / near.length;
});

/**
 * @param {typeof import('leaflet')} L
 * @param {import('leaflet').LayerGroup} layer - Temizlenip yeniden çizilir.
 * @param {{latitude:number, longitude:number, speed_kmh:number|null, estimated?:number|null}[]} points
 * @param {import('leaflet').Renderer} renderer
 */
export function drawSpeedRoute(L, layer, points, renderer) {
  layer.clearLayers();
  if (points.length < 2) return;
  L.polyline(points.map((p) => [p.latitude, p.longitude]), { color: '#14171c', weight: 9, opacity: 0.55, renderer }).addTo(layer);
  const speeds = smoothed(points);
  let run = null;
  const drawRun = () => {
    if (!run) return;
    L.polyline(run.path, { color: run.color, weight: 5, opacity: 1, renderer, ...(run.estimated ? { dashArray: '8 6', lineCap: 'butt' } : {}) }).addTo(layer);
  };
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1], points[i]];
    const estimated = Boolean(a.estimated || b.estimated);
    // Hız farkı büyükse parça bölünür: renk sıçramadan, ara tonlardan geçerek değişir.
    const pieces = estimated ? 1 : Math.min(12, Math.max(1, Math.ceil(Math.abs(speeds[i] - speeds[i - 1]) / 4)));
    const at = (t) => [a.latitude + (b.latitude - a.latitude) * t, a.longitude + (b.longitude - a.longitude) * t];
    for (let k = 0; k < pieces; k += 1) {
      const color = colorForSpeed(speeds[i - 1] + (speeds[i] - speeds[i - 1]) * ((k + 0.5) / pieces));
      if (!run || run.color !== color || run.estimated !== estimated) {
        drawRun();
        run = { color, estimated, path: [at(k / pieces)] };
      }
      run.path.push(at((k + 1) / pieces));
    }
  }
  drawRun();
}
