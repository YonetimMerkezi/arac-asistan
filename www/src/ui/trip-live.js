/**
 * trip-live.js
 * Kayıt sürerken canlı kart: mesafe, süreler, anlık ve ortalama hız, rota haritası ve hız grafiği.
 */

import { getActiveTripStats, finishTrip } from '../trip/trip-recorder.js';
import { getLivePidValue } from '../core/vehicle-live-data-store.js';
import { drawSpeedRoute } from '../trip/route-layer.js';
import { getOutsideTemp, formatOutsideTemp } from '../core/outside-temp.js';
import { getUnits } from '../core/units-store.js';
import { formatDistanceOrSpeed } from '../core/unit-conversion.js';
import { logWarn } from '../core/logger.js';

const REFRESH_MS = 2000;
/** Grafik ve harita çok uzun yolculukta seyreltilerek çizilir. */
const MAX_DRAWN = 1500;

let current = null;

const speed = (kmh) => {
  const { value, unit } = formatDistanceOrSpeed(kmh, getUnits().distance, 'km/h');
  return `${value.toFixed(0)} ${unit.replace('km/h', 'km/sa')}`;
};
const duration = (seconds) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} sa ${m} dk` : `${m} dk`;
};
const thin = (points) => {
  const step = Math.ceil(points.length / MAX_DRAWN);
  return step > 1 ? points.filter((_, i) => i % step === 0 || i === points.length - 1) : points;
};

export function unmountLiveTrip() {
  if (!current) return;
  clearInterval(current.timer);
  current.destroyChart?.();
  current.map?.remove();
  current = null;
}

/**
 * @param {HTMLElement} host
 * @param {() => void} onEnded - Yolculuk bitince liste yenilenir.
 */
export function mountLiveTrip(host, onEnded) {
  unmountLiveTrip();
  const fact = (label, key) => `<div class="sg-fact"><span>${label}</span><strong data-live="${key}">--</strong></div>`;
  host.innerHTML = `
    <div class="sg-hero sg-live">
      <p class="sg-hero__label" data-live="title">Yolculuk kaydediliyor</p>
      <p class="sg-hero__value" data-live="distance">--</p>
      <div class="sg-facts">
        ${fact('Sürüş (molasız)', 'moving')}${fact('Toplam (molalı)', 'total')}${fact('Şu an', 'speed')}${fact('Ortalama', 'average')}${fact('En yüksek', 'max')}<div class="sg-fact" data-live="temp-box" hidden><span>Dış sıcaklık</span><strong data-live="temp"></strong></div>
      </div>
      <button type="button" class="sg-main sg-soft" data-live="finish" hidden>Yolculuğu bitir</button>
    </div>
    <div class="sg-map sg-live-map" data-live="map" hidden></div>
    <div class="sg-card" data-live="chart" hidden><div style="position:relative; height:180px;"><canvas></canvas></div></div>`;
  const el = (key) => host.querySelector(`[data-live="${key}"]`);
  const live = { timer: null, map: null, layer: null, drawn: 0, follow: true, destroyChart: null, updateChart: null, loading: false };
  current = live;

  el('finish').addEventListener('click', async () => {
    await finishTrip();
    onEnded();
  });

  const draw = async (points) => {
    if (live.loading) return;
    live.loading = true;
    try {
      const [{ default: L }, { offlineTileLayer }, charts] = await Promise.all([
        import('leaflet'), import('../maps/offline-tile-layer.js'), import('../charts/trip-chart.js'),
      ]);
      if (current !== live) return;
      el('map').hidden = false;
      el('chart').hidden = false;
      const last = [points[points.length - 1].latitude, points[points.length - 1].longitude];
      if (!live.map) {
        live.map = L.map(el('map'), { zoomControl: true }).setView(last, 15);
        offlineTileLayer({ attribution: '© OpenStreetMap katkıda bulunanlar' }).addTo(live.map);
        live.layer = L.layerGroup().addTo(live.map);
        live.renderer = L.canvas({ padding: 0.3 });
        live.marker = L.circleMarker(last, { radius: 8, color: '#fff', weight: 3, fillColor: '#14171c', fillOpacity: 1 }).addTo(live.map);
        // Kullanıcı haritayı kaydırırsa araç takibi bırakılır.
        live.map.on('dragstart', () => { live.follow = false; });
        const canvas = host.querySelector('canvas');
        charts.renderTripSpeedChart(canvas, points);
        live.destroyChart = () => charts.destroyTripChart(canvas);
        live.updateChart = (list) => charts.updateTripSpeedChart(canvas, list);
      } else {
        live.updateChart(points);
      }
      drawSpeedRoute(L, live.layer, points, live.renderer);
      live.marker.setLatLng(last).bringToFront();
      if (live.follow) live.map.panTo(last, { animate: false });
    } catch (error) {
      logWarn('trip-live', 'Canlı harita çizilemedi', error);
    } finally {
      live.loading = false;
    }
  };

  const refresh = () => {
    const stats = getActiveTripStats();
    if (!stats) { unmountLiveTrip(); setTimeout(onEnded, 1500); return; }
    if (!host.isConnected || !host.offsetParent) return; // ekran görünmüyor
    const totalS = (Date.now() - stats.startedAt) / 1000;
    const distance = formatDistanceOrSpeed(stats.distanceKm, getUnits().distance, 'km');
    el('title').textContent = stats.paused ? 'Mola · araç bağlantısı yok' : 'Yolculuk kaydediliyor';
    el('distance').innerHTML = `${distance.value.toFixed(1).replace('.', ',')} <small>${distance.unit}</small>`;
    el('moving').textContent = duration(stats.movingS);
    el('total').textContent = duration(totalS);
    const now = getLivePidValue('0D')?.value ?? (Date.now() - (stats.track.at(-1)?.recorded_at ?? 0) < 10000 ? stats.track.at(-1).speed_kmh : null);
    el('speed').textContent = now === null ? '--' : speed(now);
    el('average').textContent = stats.movingS >= 30 ? speed(stats.distanceKm / (stats.movingS / 3600)) : '--';
    el('max').textContent = speed(stats.maxSpeedKmh);
    const temp = getOutsideTemp();
    el('temp-box').hidden = temp === null;
    if (temp !== null) el('temp').textContent = formatOutsideTemp(temp);
    el('finish').hidden = !stats.paused;
    if (stats.track.length > 1 && stats.track.length !== live.drawn) {
      live.drawn = stats.track.length;
      void draw(thin(stats.track));
    }
  };
  live.timer = setInterval(refresh, REFRESH_MS);
  refresh();
}
