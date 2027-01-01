/**
 * trip-replay.js
 * Kaydedilen yolculuğu haritada küçük bir arabayla canlandırır: oynat/duraklat, hız seçimi ve ileri-geri sarma.
 */

import { drawVehicle } from '../maps/vehicle-3d.js';
import { getVehicleMarker } from '../core/vehicle-marker-preference.js';
import { haversineDistanceKm } from '../trip/geo-utils.js';

const RATES = [10, 30, 60, 120];
const CAR_PX = 54;
/** Araç yerinde beklerken geçen süre canlandırmada en çok bu kadar sürer (ms, gerçek zaman): mola izlenmez. */
const MAX_IDLE_MS = 20000;

const PLAY = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';

/** Her noktanın canlandırma zaman çizelgesindeki yeri (ms). Beklemeler kısaltılır. */
export function replayTimeline(points) {
  const times = [0];
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1], points[i]];
    const ms = Math.max(0, b.recorded_at - a.recorded_at);
    const still = haversineDistanceKm(a.latitude, a.longitude, b.latitude, b.longitude) < 0.03;
    times.push(times[i - 1] + (still ? Math.min(ms, MAX_IDLE_MS) : ms));
  }
  return times;
}

const bearing = (a, b) => {
  const east = (b.longitude - a.longitude) * Math.cos((a.latitude * Math.PI) / 180);
  return (Math.atan2(east, b.latitude - a.latitude) * 180) / Math.PI;
};

/**
 * @param {HTMLElement} host - Denetimlerin yerleşeceği eleman.
 * @param {typeof import('leaflet')} L
 * @param {import('leaflet').Map} map
 * @param {import('../data/trip-repository.js').TripPoint[]} points
 * @returns {() => void} Canlandırmayı durdurup kaldırır.
 */
export function mountTripReplay(host, L, map, points) {
  const times = replayTimeline(points);
  const total = times[times.length - 1];
  if (total <= 0) return () => {};

  host.innerHTML = `
    <div class="sg-replay">
      <button type="button" class="sg-icon" data-replay="play" aria-label="Oynat">${PLAY}</button>
      <input type="range" data-replay="seek" min="0" max="1000" value="0" aria-label="Yolculukta konum">
      <p data-replay="info">Oynat'a basın, yolculuk haritada canlansın</p>
      <div data-replay="rates">${RATES.map((r) => `<button type="button" data-rate="${r}"${r === 30 ? ' aria-pressed="true"' : ''}>${r}×</button>`).join('')}</div>
    </div>`;
  const el = (key) => host.querySelector(`[data-replay="${key}"]`);
  const button = el('play');
  const seek = el('seek');

  const size = Math.round(CAR_PX * Math.min(3, window.devicePixelRatio || 1));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  canvas.style.cssText = `width:${CAR_PX}px;height:${CAR_PX}px;display:block;`;
  const car = L.marker([points[0].latitude, points[0].longitude], {
    icon: L.divIcon({ className: 'sg-replay-car', html: canvas, iconSize: [CAR_PX, CAR_PX], iconAnchor: [CAR_PX / 2, CAR_PX / 2] }),
    interactive: false,
    zIndexOffset: 1000,
  }).addTo(map);

  let position = 0;
  let index = 1;
  let rate = 30;
  let frame = null;
  let last = 0;
  let heading = null;

  const show = () => {
    while (index < points.length - 1 && times[index] < position) index += 1;
    while (index > 1 && times[index - 1] > position) index -= 1;
    const [a, b] = [points[index - 1], points[index]];
    const span = times[index] - times[index - 1];
    const t = span > 0 ? Math.min(1, Math.max(0, (position - times[index - 1]) / span)) : 1;
    const at = [a.latitude + (b.latitude - a.latitude) * t, a.longitude + (b.longitude - a.longitude) * t];
    car.setLatLng(at);
    // Dururken GPS oynaması arabayı döndürmesin.
    const moved = haversineDistanceKm(a.latitude, a.longitude, b.latitude, b.longitude) > 0.008;
    const next = moved ? bearing(a, b) : heading ?? bearing(points[0], points[points.length - 1]);
    if (heading === null || Math.abs(((next - heading + 540) % 360) - 180) > 2) {
      heading = next;
      drawVehicle(canvas, { ...getVehicleMarker(), pitch: 40, bearing: heading });
    }
    const speed = (a.speed_kmh ?? 0) + ((b.speed_kmh ?? 0) - (a.speed_kmh ?? 0)) * t;
    const clock = new Date(a.recorded_at + (b.recorded_at - a.recorded_at) * t).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
    el('info').textContent = `${clock} · ${Math.round(speed)} km/sa${a.estimated || b.estimated ? ' (tahmini)' : ''}`;
    seek.value = String(Math.round((position / total) * 1000));
    if (frame !== null && !map.getBounds().pad(-0.2).contains(at)) map.panTo(at);
  };

  const pause = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    button.innerHTML = PLAY;
    button.setAttribute('aria-label', 'Oynat');
  };
  const step = (now) => {
    if (!canvas.isConnected) { pause(); return; }
    position = Math.min(total, position + Math.min(100, now - last) * rate);
    last = now;
    show();
    if (position >= total) pause();
    else frame = requestAnimationFrame(step);
  };
  button.addEventListener('click', () => {
    if (frame !== null) { pause(); return; }
    if (position >= total) position = 0;
    // Uzaktan bakılıyorsa araba seçilebilsin diye yaklaşılır.
    if (position === 0) map.setView(car.getLatLng(), Math.max(map.getZoom(), 14), { animate: false });
    button.innerHTML = PAUSE;
    button.setAttribute('aria-label', 'Duraklat');
    last = performance.now();
    frame = requestAnimationFrame(step);
  });
  seek.addEventListener('input', () => {
    position = (Number(seek.value) / 1000) * total;
    show();
    map.panTo(car.getLatLng(), { animate: false });
  });
  el('rates').addEventListener('click', (event) => {
    const chosen = event.target.closest('[data-rate]');
    if (!chosen) return;
    rate = Number(chosen.dataset.rate);
    el('rates').querySelectorAll('button').forEach((b) => b.toggleAttribute('aria-pressed', b === chosen));
    chosen.setAttribute('aria-pressed', 'true');
  });

  drawVehicle(canvas, { ...getVehicleMarker(), pitch: 40, bearing: bearing(points[0], points[1]) });
  return () => { pause(); car.remove(); };
}
