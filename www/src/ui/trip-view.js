/**
 * trip-view.js
 * ---------------------------------------------------------------------------
 * Yolculuklar ekranı: geçmiş yolculukları listeler, birine dokununca
 * detay (özet + hız grafiği + PDF/Excel dışa aktarma) gösterir.
 *
 * Veri: trip-repository.js. Grafik: charts/trip-chart.js.
 * Dışa aktarma: trip-report-pdf.js / trip-report-excel.js + file-export.js.
 * ---------------------------------------------------------------------------
 */

import { listTrips, getTripDetail, deleteTrip } from '../data/trip-repository.js';
import { getActiveTripStats } from '../trip/trip-recorder.js';
import { onPosition } from '../core/gps-tracker.js';
import { saveAndShareReport } from '../trip/file-export.js';
import { onStateChange as onBluetoothStateChange } from '../bluetooth/bluetooth-manager.js';
import { getUnits } from '../core/units-store.js';
import { formatDistanceOrSpeed } from '../core/unit-conversion.js';
import { logError, logWarn } from '../core/logger.js';
import { SPEED_BANDS, colorForSpeed } from '../trip/speed-colors.js';
import { completeTripRoute, completeOldTrips } from '../trip/trip-gap-filler.js';
import { navigateTo, onViewChange } from '../core/view-router.js';

/** @type {import('leaflet').Map|null} Rota haritasının Leaflet örneği - detay
 * ekranından çıkınca temizlenir (bellek sızıntısı önleme). */
let tripMap = null;

/** @type {HTMLElement|null} */
let container = null;

/** @type {'list'|'detail'} Canlı konum güncellemesinin listedeki kartı mı,
 * yoksa hiçbir şeyi mi etkileyeceğini bilmek için (detay ekranındayken
 * dokunmamalı). */
let viewMode = 'list';

/**
 * Yolculuklar görünümünü başlatır ve listeyi yükler.
 */
export function initTripView() {
  container = document.querySelector('[data-view="trip"]');
  if (!container) {
    logWarn('trip-view', 'Yolculuklar konteyneri bulunamadı');
    return;
  }

  renderList();
  onViewChange((view) => {
    if (view !== 'trip') return;
    if (viewMode === 'list') renderList();
    // Konumu kesilmiş eski yolculuklar kara yolundan tamamlanır; değişen varsa liste yenilenir.
    void completeOldTrips().then((changed) => { if (changed && viewMode === 'list') renderList(); });
  });

  // Bağlantı kurulunca (yolculuk BAŞLAYABİLİR) ve kesilince (yolculuk
  // BİTER) listeyi tazele - böylece canlı kart doğru anda belirir/kaybolur.
  let lastStatus = null;
  onBluetoothStateChange((state) => {
    // Ayrıntı ekranı açıkken listeye atılmasın; yalnızca sinyal kalitesi değişince de yeniden çizilmesin.
    if (state.status === lastStatus) return;
    lastStatus = state.status;
    if (viewMode === 'list') renderList();
  });

  // DÜZELTME: önceden ekran yalnızca yolculuk BİTİNCE (yukarıdaki olay)
  // güncelleniyordu - sürüş SIRASINDA hiçbir ilerleme gösterilmiyordu.
  // Artık her GPS güncellemesinde, EĞER liste ekranındaysak VE aktif bir
  // yolculuk varsa, canlı kartın rakamları (tam yeniden çizim olmadan,
  // titremeyi önlemek için) güncellenir.
  onPosition((position) => {
    if (viewMode !== 'list') return;
    updateLiveTripCard(position);
  });
}

/**
 * Yolculuk listesini yükler ve çizer - devam eden bir yolculuk varsa en
 * üste canlı bir ilerleme kartı ekler.
 */
async function renderList() {
  if (!container) return;
  viewMode = 'list';

  const trips = await listTrips();
  if (viewMode !== 'list') return; // liste okunurken bir yolculuğun ayrıntısı açıldı
  const activeStats = getActiveTripStats();
  const liveCardHtml = activeStats ? buildLiveTripCardHtml(activeStats) : '';

  if (trips.length === 0 && !activeStats) {
    container.innerHTML = `
      <div class="sda-empty-state">
        <p class="sda-empty-state__title">Henüz yolculuk yok</p>
        <p>Araca bağlandığında yolculuk kaydı otomatik başlayacak.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    ${liveCardHtml}
    <button type="button" data-open-analysis class="sda-btn sda-btn--secondary" style="width:100%; margin-bottom:12px;">Sürüş analizi ve puanı</button>
    <div data-trip-list></div>`;
  container.querySelector('[data-open-analysis]').addEventListener('click', () => navigateTo('ai'));
  const listEl = container.querySelector('[data-trip-list]');

  for (const trip of trips) {
    const item = document.createElement('div');
    item.className = 'sda-card';
    item.style.cssText = 'display:flex; align-items:center; gap:8px; width:100%; margin-bottom: var(--sda-space-3);';

    const info = document.createElement('button');
    info.type = 'button';
    info.style.cssText = 'flex:1; text-align:left; border:none; background:none; cursor:pointer; padding:0;';
    info.innerHTML = `
      <p class="sda-card__label">${new Date(trip.start_time).toLocaleDateString('tr-TR')}</p>
      <p class="sda-card__value" style="font-size:1.1rem;">${formatTripDistance(trip.distance_km)} · ${formatTripSpeed(trip.avg_speed_kmh)} ort.</p>
    `;
    info.addEventListener('click', () => {
      viewMode = 'detail';
      renderDetail(trip.id);
    });

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.setAttribute('aria-label', 'Yolculuğu sil');
    deleteBtn.style.cssText = 'border:none; background:none; cursor:pointer; font-size:1.2rem; padding:8px; color:var(--sda-danger, #e63946);';
    deleteBtn.textContent = '🗑';
    deleteBtn.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (!confirm('Bu yolculuk kaydı silinsin mi? Bu işlem geri alınamaz.')) return;
      try {
        await deleteTrip(trip.id);
        renderList();
      } catch (error) {
        logError('trip-view', 'Yolculuk silinemedi', error);
        alert('Yolculuk silinemedi. Lütfen tekrar deneyin.');
      }
    });

    item.appendChild(info);
    item.appendChild(deleteBtn);
    listEl.appendChild(item);
  }
}

/**
 * @param {{startedAt: number, distanceKm: number, maxSpeedKmh: number}} stats
 * @returns {string}
 */
function buildLiveTripCardHtml(stats) {
  const elapsedMinutes = Math.round((Date.now() - stats.startedAt) / 60000);
  return `
    <div class="sda-card sda-card--elevated" style="margin-bottom:var(--sda-space-4); border:1px solid var(--sda-accent);">
      <p class="sda-card__label" style="color:var(--sda-accent);">● Devam Eden Yolculuk</p>
      <div class="sda-grid" style="margin-top:8px;">
        <div><p class="sda-card__label">Mesafe</p><p data-live-distance class="sda-card__value">${formatTripDistance(stats.distanceKm)}</p></div>
        <div><p class="sda-card__label">Süre</p><p data-live-duration class="sda-card__value">${elapsedMinutes} dk</p></div>
        <div><p class="sda-card__label">Azami Hız</p><p data-live-max-speed class="sda-card__value">${formatTripSpeed(stats.maxSpeedKmh)}</p></div>
        <div><p class="sda-card__label">Şu Anki Hız</p><p data-live-current-speed class="sda-card__value">--</p></div>
      </div>
    </div>
  `;
}

/**
 * Canlı yolculuk kartının rakamlarını GPS akışına göre günceller - tam
 * yeniden çizim YAPMAZ (liste kaybolup titremesin diye), yalnızca ilgili
 * metin düğümlerini günceller.
 * @param {import('../core/gps-tracker.js').LivePosition} position
 */
function updateLiveTripCard(position) {
  const stats = getActiveTripStats();
  const card = container?.querySelector('[data-live-distance]')?.closest('.sda-card');
  if (!container) return;

  if (!stats) {
    if (card) renderList(); // Yolculuk bu arada bittiyse listeyi tazele.
    return;
  }
  if (!card) return; // Kart henüz DOM'da değil (renderList henüz eklemedi) - sıradaki tikte tekrar denenir.

  const distanceEl = container.querySelector('[data-live-distance]');
  const durationEl = container.querySelector('[data-live-duration]');
  const maxSpeedEl = container.querySelector('[data-live-max-speed]');
  const currentSpeedEl = container.querySelector('[data-live-current-speed]');

  if (distanceEl) distanceEl.textContent = formatTripDistance(stats.distanceKm);
  if (durationEl) durationEl.textContent = `${Math.round((Date.now() - stats.startedAt) / 60000)} dk`;
  if (maxSpeedEl) maxSpeedEl.textContent = formatTripSpeed(stats.maxSpeedKmh);
  if (currentSpeedEl) currentSpeedEl.textContent = formatTripSpeed(position.speedKmh);
}

/**
 * Bir yolculuğun detayını (özet, grafik, dışa aktarma düğmeleri) gösterir.
 * @param {number} tripId
 */
async function renderDetail(tripId) {
  if (!container) return;
  if (navigator.onLine) await Promise.race([completeTripRoute(tripId), new Promise((resolve) => setTimeout(resolve, 6000))]);
  if (viewMode !== 'detail') return;
  const { trip, points } = await getTripDetail(tripId);
  if (!trip) return;

  container.innerHTML = `
    <button type="button" data-back style="background:none;border:none;color:var(--sda-accent);margin-bottom:var(--sda-space-3);">← Geri</button>
    <div class="sda-grid" style="margin-bottom:var(--sda-space-4);">
      <div class="sda-card"><p class="sda-card__label">Mesafe</p><p class="sda-card__value">${formatTripDistance(trip.distance_km)}</p></div>
      <div class="sda-card"><p class="sda-card__label">Süre</p><p class="sda-card__value">${formatDuration(trip.duration_s)}</p></div>
      <div class="sda-card"><p class="sda-card__label">Ort. Hız</p><p class="sda-card__value">${formatTripSpeed(trip.avg_speed_kmh)}</p></div>
      <div class="sda-card"><p class="sda-card__label">Yakıt</p><p class="sda-card__value">${trip.fuel_used_l > 0 ? `${trip.fuel_used_l.toFixed(2)} L` : '—'}</p></div>
      <div class="sda-card"><p class="sda-card__label">Azami Hız</p><p class="sda-card__value">${formatTripSpeed(trip.max_speed_kmh)}</p></div>
      <div class="sda-card"><p class="sda-card__label">Yakıt Maliyeti</p><p class="sda-card__value">${trip.fuel_cost ? `≈ ${trip.fuel_cost.toFixed(0)} ₺` : '—'}</p></div>
    </div>
    ${points.length > 1 ? `
    <div data-trip-map style="height:300px; border-radius:var(--sda-radius-2); overflow:hidden; margin-bottom:8px;"></div>
    <div style="display:flex; flex-wrap:wrap; gap:4px 12px; margin-bottom:var(--sda-space-4); font-size:.78rem; color:var(--sda-text-muted);">
      ${SPEED_BANDS.map((b) => `<span style="display:inline-flex; align-items:center; gap:5px;"><i style="width:16px; height:5px; border-radius:3px; background:${b.color};"></i>${b.label}</span>`).join('')}
      <span>km/sa</span>
      ${points.some((p) => p.estimated) ? '<span style="flex-basis:100%;">Kesik çizgi: konum alınamadı, kara yolundan tamamlandı.</span>' : ''}
    </div>
    <p class="sda-card__label">Hız grafiği</p>
    <div style="position:relative; height:220px;"><canvas data-trip-chart></canvas></div>` : '<p class="sda-card__label">Bu yolculukta harita ve grafik için yeterli konum yok.</p>'}
    <div style="display:flex; gap: var(--sda-space-3); margin-top: var(--sda-space-4);">
      <button type="button" data-export="pdf" class="sda-nav-btn" style="background:var(--sda-accent-soft); flex:1;">PDF</button>
      <button type="button" data-export="excel" class="sda-nav-btn" style="background:var(--sda-accent-2-soft); flex:1;">Excel</button>
    </div>
  `;

  const canvas = container.querySelector('[data-trip-chart]');
  // Harita, grafik ve rapor kitaplıkları açılışta değil, burada yüklenir.
  let destroyChart = null;
  if (canvas) {
    void import('../charts/trip-chart.js').then((chart) => {
      if (!canvas.isConnected) return;
      chart.renderTripSpeedChart(canvas, points, { averageKmh: trip.avg_speed_kmh, onSelect: (index) => showPointOnMap(points[index]) });
      destroyChart = () => chart.destroyTripChart(canvas);
    }).catch((error) => logError('trip-view', 'Hız grafiği çizilemedi', error));
  }

  const mapEl = container.querySelector('[data-trip-map]');
  if (mapEl && points.length > 1) void renderTripRouteMap(mapEl, points).catch((error) => logError('trip-view', 'Rota haritası çizilemedi', error));

  container.querySelector('[data-back]')?.addEventListener('click', () => {
    destroyChart?.();
    if (tripMap) { tripMap.remove(); tripMap = null; }
    renderList();
  });

  container.querySelector('[data-export="pdf"]')?.addEventListener('click', async () => {
    try {
      const { generateTripPdfReport } = await import('../trip/trip-report-pdf.js');
      const blob = generateTripPdfReport(trip);
      if (!await saveAndShareReport(blob, `yolculuk-${trip.id}.pdf`)) alert('Rapor paylaşılamadı.');
    } catch (error) {
      logError('trip-view', 'PDF raporu oluşturulamadı', error);
      alert('PDF raporu oluşturulamadı. Lütfen tekrar deneyin.');
    }
  });

  container.querySelector('[data-export="excel"]')?.addEventListener('click', async () => {
    try {
      const { generateTripExcelReport } = await import('../trip/trip-report-excel.js');
      const blob = generateTripExcelReport(trip, points);
      if (!await saveAndShareReport(blob, `yolculuk-${trip.id}.xlsx`)) alert('Rapor paylaşılamadı.');
    } catch (error) {
      logError('trip-view', 'Excel raporu oluşturulamadı', error);
      alert('Excel raporu oluşturulamadı. Lütfen tekrar deneyin.');
    }
  });
}

/**
 * Bir yolculuğun GPS noktalarını haritada gösterir: rota, ANLIK HIZA göre
 * renklendirilmiş kısa çizgi parçalarından oluşur; başlangıç (yeşil bayrak),
 * bitiş (siyah/beyaz bayrak) ve tespit edilen duraklama noktaları (⏸)
 * ayrıca işaretlenir.
 * @param {HTMLElement} mapEl
 * @param {import('../data/trip-repository.js').TripPoint[]} points
 */
async function renderTripRouteMap(mapEl, points) {
  const [{ default: L }, { offlineTileLayer }] = await Promise.all([import('leaflet'), import('../maps/offline-tile-layer.js')]);
  if (!mapEl.isConnected) return; // bu arada listeye dönüldü
  if (tripMap) { tripMap.remove(); tripMap = null; }

  tripMap = L.map(mapEl, { zoomControl: true });
  offlineTileLayer({ attribution: '© OpenStreetMap katkıda bulunanlar' }).addTo(tripMap);

  // Hıza göre renkli çizgi; altındaki koyu kontur açık renkleri haritada okunur kılar. Aynı renkteki ardışık
  // parçalar tek çizgide birleşir (uzun yolculukta binlerce katman olmasın).
  const canvasRenderer = L.canvas({ padding: 0.3 });
  L.polyline(points.map((p) => [p.latitude, p.longitude]), { color: '#14171c', weight: 9, opacity: 0.55, renderer: canvasRenderer }).addTo(tripMap);
  let run = null;
  const drawRun = () => {
    if (!run) return;
    L.polyline(run.path, {
      color: run.color, weight: 5, opacity: 1, renderer: canvasRenderer, lineCap: 'butt', ...(run.estimated ? { dashArray: '8 6' } : {}),
    }).addTo(tripMap);
  };
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1], points[i]];
    const color = colorForSpeed(b.speed_kmh);
    const estimated = Boolean(a.estimated || b.estimated);
    if (!run || run.color !== color || run.estimated !== estimated) {
      drawRun();
      run = { color, estimated, path: [[a.latitude, a.longitude]] };
    }
    run.path.push([b.latitude, b.longitude]);
  }
  drawRun();

  const flagIcon = (emoji) => L.divIcon({
    className: 'sda-trip-flag-marker',
    html: `<div style="font-size:22px; line-height:1; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">${emoji}</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 22],
  });

  const start = points[0];
  const finish = points[points.length - 1];
  L.marker([start.latitude, start.longitude], { icon: flagIcon('🟢') }).addTo(tripMap).bindPopup('Başlangıç');
  L.marker([finish.latitude, finish.longitude], { icon: flagIcon('🏁') }).addTo(tripMap).bindPopup('Bitiş');

  for (const stop of detectStops(points)) {
    L.marker([stop.latitude, stop.longitude], {
      icon: L.divIcon({
        className: 'sda-trip-stop-marker',
        html: '<div style="width:14px;height:14px;border-radius:50%;background:#555;border:2px solid white;display:flex;align-items:center;justify-content:center;font-size:9px;">⏸</div>',
        iconSize: [16, 16],
      }),
    }).addTo(tripMap).bindPopup('Duraklama');
  }

  const bounds = L.latLngBounds(points.map((p) => [p.latitude, p.longitude]));
  tripMap.fitBounds(bounds, { padding: [24, 24] });
  setTimeout(() => tripMap?.invalidateSize(), 150);
}

/** Grafikte dokunulan anın haritadaki yeri. */
let cursor = null;
async function showPointOnMap(point) {
  if (!tripMap || !point) return;
  const { default: L } = await import('leaflet');
  if (!tripMap) return;
  if (!cursor || cursor._map !== tripMap) {
    cursor = L.circleMarker([point.latitude, point.longitude], { radius: 8, color: '#fff', weight: 3, fillColor: '#14171c', fillOpacity: 1 }).addTo(tripMap);
  }
  cursor.setLatLng([point.latitude, point.longitude]);
}

/**
 * Ardışık düşük hızlı (< 3 km/h) noktalardan, en az 60 saniye süren
 * grupları "duraklama" sayar ve her grubun orta noktasını döndürür - her
 * düşük hızlı GPS noktasını ayrı ayrı işaretlemek haritayı gereksiz
 * doldurur.
 * @param {import('../data/trip-repository.js').TripPoint[]} points
 * @returns {import('../data/trip-repository.js').TripPoint[]}
 */
function detectStops(points) {
  const STOP_SPEED_THRESHOLD = 3;
  const MIN_STOP_DURATION_MS = 60000;
  const stops = [];
  let runStart = null;

  const closeRun = (runEndIndex) => {
    if (runStart === null) return;
    const startP = points[runStart];
    const endP = points[runEndIndex];
    if (endP.recorded_at - startP.recorded_at >= MIN_STOP_DURATION_MS) {
      stops.push(points[Math.floor((runStart + runEndIndex) / 2)]);
    }
    runStart = null;
  };

  points.forEach((p, i) => {
    const isSlow = (p.speed_kmh ?? 0) < STOP_SPEED_THRESHOLD;
    if (isSlow && runStart === null) runStart = i;
    if (!isSlow && runStart !== null) closeRun(i - 1);
  });
  closeRun(points.length - 1);

  return stops;
}

/**
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${hours} sa ${minutes} dk`;
}

/**
 * Mesafeyi kullanıcının Ayarlar'dan seçtiği birime (km/mil) çevirip biçimlendirir.
 * @param {number} km
 * @returns {string}
 */
function formatTripDistance(km) {
  const { value, unit } = formatDistanceOrSpeed(km, getUnits().distance, 'km');
  return `${value.toFixed(1)} ${unit}`;
}

/**
 * @param {number} kmh
 * @returns {string}
 */
function formatTripSpeed(kmh) {
  const { value, unit } = formatDistanceOrSpeed(kmh, getUnits().distance, 'km/h');
  return `${value.toFixed(0)} ${unit}`;
}
