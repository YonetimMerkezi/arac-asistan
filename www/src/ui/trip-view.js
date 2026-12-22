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

import { listTrips, listTripsSince, getTripDetail, deleteTrip } from '../data/trip-repository.js';
import { getActiveTripStats } from '../trip/trip-recorder.js';
import { onPosition } from '../core/gps-tracker.js';
import { saveAndShareReport } from '../trip/file-export.js';
import { onStateChange as onBluetoothStateChange } from '../bluetooth/bluetooth-manager.js';
import { iconMarkup } from './icons.js';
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
    container.innerHTML = '<div class="sg-hero"><p class="sg-hero__label">Yolculuklar</p><p class="sg-hero__note">Araca bağlandığınızda kayıt kendiliğinden başlar; rota, hız ve süre burada görünür.</p></div>';
    return;
  }

  const now = new Date();
  const monthTrips = await listTripsSince(new Date(now.getFullYear(), now.getMonth(), 1).getTime());
  if (viewMode !== 'list') return;
  const sum = (key) => monthTrips.reduce((total, t) => total + (t[key] ?? 0), 0);

  container.innerHTML = `
    ${liveCardHtml}
    <div class="sg-hero">
      <p class="sg-hero__label">Bu ay gidilen yol</p>
      <p class="sg-hero__value">${valueWithUnit(formatTripDistance(sum('distance_km'), 0))}</p>
      <div class="sg-facts">
        ${fact('Yolculuk', monthTrips.length)}
        ${fact('Sürüş süresi', formatDuration(sum('duration_s')))}
        ${fact('Yakıt maliyeti', sum('fuel_cost') > 0 ? `≈ ${Math.round(sum('fuel_cost')).toLocaleString('tr-TR')} ₺` : '—')}
      </div>
    </div>
    <button type="button" data-open-analysis class="sg-main sg-soft">${iconMarkup('analytics', { size: 20 })} Sürüş analizi ve puanı</button>
    <div data-trip-list></div>`;
  container.querySelector('[data-open-analysis]').addEventListener('click', () => navigateTo('ai'));

  // Günlere göre gruplanır.
  const days = new Map();
  for (const trip of trips) {
    const key = dayTitle(trip.start_time);
    if (!days.has(key)) days.set(key, []);
    days.get(key).push(trip);
  }
  const listEl = container.querySelector('[data-trip-list]');
  listEl.innerHTML = [...days].map(([day, rows]) => `
    <section>
      <p class="sg-title">${day}<small>${formatTripDistance(rows.reduce((t, x) => t + x.distance_km, 0))}</small></p>
      <div class="sg-list">${rows.map((trip) => `
        <div class="sg-row">
          <button type="button" class="sg-row__body" data-open-trip="${trip.id}">
            <span class="sg-row__top"><span>${formatTripDistance(trip.distance_km)}</span><span>${formatDuration(trip.duration_s)}</span></span>
            <span class="sg-row__sub" style="display:block;">${timeRange(trip)} · ort. ${formatTripSpeed(trip.avg_speed_kmh)}</span>
          </button>
          <button type="button" class="sg-icon sg-icon--danger" data-delete-trip="${trip.id}" aria-label="Yolculuğu sil">${iconMarkup('delete', { size: 20 })}</button>
        </div>`).join('')}
      </div>
    </section>`).join('');

  listEl.addEventListener('click', async (event) => {
    const open = event.target.closest('[data-open-trip]');
    if (open) {
      viewMode = 'detail';
      void renderDetail(Number(open.dataset.openTrip));
      return;
    }
    const remove = event.target.closest('[data-delete-trip]');
    if (remove && await confirmDelete(Number(remove.dataset.deleteTrip))) renderList();
  });
}

/** @returns {Promise<boolean>} Silindi mi */
async function confirmDelete(tripId) {
  if (!confirm('Bu yolculuk kaydı silinsin mi? Bu işlem geri alınamaz.')) return false;
  try {
    await deleteTrip(tripId);
    return true;
  } catch (error) {
    logError('trip-view', 'Yolculuk silinemedi', error);
    alert('Yolculuk silinemedi. Lütfen tekrar deneyin.');
    return false;
  }
}

const fact = (label, value) => `<div class="sg-fact"><span>${label}</span><strong>${value}</strong></div>`;

/** "18.1 km" → birimi küçük yazılmış HTML. */
function valueWithUnit(text) {
  const [value, ...unit] = text.split(' ');
  return `${value} <small>${unit.join(' ')}</small>`;
}

const clock = (time) => new Date(time).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
const timeRange = (trip) => `${clock(trip.start_time)} – ${clock(trip.end_time ?? trip.start_time + (trip.duration_s ?? 0) * 1000)}`;

/** "Bugün", "Dün" ya da "21 Aralık Pazartesi". */
function dayTitle(time) {
  const dayStart = (t) => new Date(t).setHours(0, 0, 0, 0);
  const diff = Math.round((dayStart(Date.now()) - dayStart(time)) / 86400000);
  if (diff === 0) return 'Bugün';
  if (diff === 1) return 'Dün';
  const sameYear = new Date(time).getFullYear() === new Date().getFullYear();
  return new Date(time).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', weekday: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
}

/**
 * @param {{startedAt: number, distanceKm: number, maxSpeedKmh: number}} stats
 * @returns {string}
 */
function buildLiveTripCardHtml(stats) {
  return `
    <div class="sg-hero sg-live" data-live-card>
      <p class="sg-hero__label">Yolculuk kaydediliyor</p>
      <p class="sg-hero__value" data-live-distance>${valueWithUnit(formatTripDistance(stats.distanceKm))}</p>
      <div class="sg-facts">
        <div class="sg-fact"><span>Süre</span><strong data-live-duration>${formatDuration((Date.now() - stats.startedAt) / 1000)}</strong></div>
        <div class="sg-fact"><span>Şu an</span><strong data-live-current-speed>--</strong></div>
        <div class="sg-fact"><span>En yüksek</span><strong data-live-max-speed>${formatTripSpeed(stats.maxSpeedKmh)}</strong></div>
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
  const card = container?.querySelector('[data-live-card]');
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

  if (distanceEl) distanceEl.innerHTML = valueWithUnit(formatTripDistance(stats.distanceKm));
  if (durationEl) durationEl.textContent = formatDuration((Date.now() - stats.startedAt) / 1000);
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
    <div class="sg-head">
      <button type="button" data-back class="sg-icon" aria-label="Yolculuk listesine dön">${iconMarkup('back', { size: 22 })}</button>
      <h3>${dayTitle(trip.start_time)}<small>${timeRange(trip)}</small></h3>
      <button type="button" data-delete class="sg-icon sg-icon--danger" aria-label="Yolculuğu sil">${iconMarkup('delete', { size: 20 })}</button>
    </div>
    <div class="sg-hero">
      <p class="sg-hero__label">Mesafe</p>
      <p class="sg-hero__value">${valueWithUnit(formatTripDistance(trip.distance_km))}</p>
      <div class="sg-facts">
        ${fact('Süre', formatDuration(trip.duration_s))}
        ${fact('Ortalama', formatTripSpeed(trip.avg_speed_kmh))}
        ${fact('En yüksek', formatTripSpeed(trip.max_speed_kmh))}
        ${trip.fuel_used_l > 0 ? fact('Yakıt', `${trip.fuel_used_l.toFixed(2).replace('.', ',')} L`) : ''}
        ${trip.fuel_cost ? fact('Yakıt maliyeti', `≈ ${trip.fuel_cost.toFixed(0)} ₺`) : ''}
      </div>
    </div>
    ${points.length > 1 ? `
    <div data-trip-map class="sg-map"></div>
    <div class="sg-legend">
      ${SPEED_BANDS.map((b) => `<span><i style="background:${b.color};"></i>${b.label}</span>`).join('')}
      <span>km/sa</span>
      ${points.some((p) => p.estimated) ? '<span style="flex-basis:100%;">Kesik çizgi: konum alınamadı, kara yolundan tamamlandı.</span>' : ''}
    </div>
    <p class="sg-title">Hız grafiği<small>Dokunun, yeri haritada görünsün</small></p>
    <div class="sg-card"><div style="position:relative; height:220px;"><canvas data-trip-chart></canvas></div></div>
    ${speedShareMarkup(points)}` : '<div class="sg-list"><p class="sg-empty">Bu yolculukta harita ve grafik için yeterli konum yok.</p></div>'}
    <div class="sg-actions">
      <button type="button" data-export="pdf" class="sg-main sg-soft">PDF paylaş</button>
      <button type="button" data-export="excel" class="sg-main sg-soft">Excel paylaş</button>
    </div>
  `;
  container.scrollTop = 0;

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

  const leave = () => {
    destroyChart?.();
    if (tripMap) { tripMap.remove(); tripMap = null; }
    renderList();
  };
  container.querySelector('[data-back]').addEventListener('click', leave);
  container.querySelector('[data-delete]').addEventListener('click', async () => { if (await confirmDelete(trip.id)) leave(); });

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

/** Sürenin hız aralıklarına dağılımı; tahmini (GPS'siz) bölümler sayılmaz. */
function speedShareMarkup(points) {
  const times = SPEED_BANDS.map(() => 0);
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].estimated || points[i - 1].estimated) continue;
    times[SPEED_BANDS.findIndex((b) => (points[i].speed_kmh ?? 0) < b.below)] += Math.min(30000, points[i].recorded_at - points[i - 1].recorded_at);
  }
  const total = times.reduce((a, b) => a + b, 0);
  if (total < 60000) return '';
  const used = SPEED_BANDS.map((b, i) => ({ ...b, share: times[i] / total })).filter((b) => b.share > 0);
  return `
    <p class="sg-title">Süre hangi hızda geçti</p>
    <div class="sg-card">
      <div class="sg-share">${used.map((b) => `<i style="flex:${b.share}; background:${b.color};"></i>`).join('')}</div>
      <div class="sg-legend">${used.map((b) => `<span><i style="background:${b.color};"></i>${b.label}: %${Math.round(b.share * 100)}</span>`).join('')}</div>
    </div>`;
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
  const hours = Math.floor((totalSeconds ?? 0) / 3600);
  const minutes = Math.floor(((totalSeconds ?? 0) % 3600) / 60);
  return hours ? `${hours} sa ${minutes} dk` : `${minutes} dk`;
}

/**
 * Mesafeyi kullanıcının Ayarlar'dan seçtiği birime (km/mil) çevirip biçimlendirir.
 * @param {number} km
 * @returns {string}
 */
function formatTripDistance(km, digits = 1) {
  const { value, unit } = formatDistanceOrSpeed(km, getUnits().distance, 'km');
  return `${value.toFixed(digits).replace('.', ',')} ${unit}`;
}

/**
 * @param {number} kmh
 * @returns {string}
 */
function formatTripSpeed(kmh) {
  const { value, unit } = formatDistanceOrSpeed(kmh, getUnits().distance, 'km/h');
  return `${value.toFixed(0)} ${unit.replace('km/h', 'km/sa')}`;
}
