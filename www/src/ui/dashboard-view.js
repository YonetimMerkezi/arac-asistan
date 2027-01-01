/**
 * dashboard-view.js
 * ---------------------------------------------------------------------------
 * Ana ekran (Panel) görünümü - TAMAMEN KULLANICI ÖZELLEŞTİRİLEBİLİR.
 *
 * Sorumlulukları:
 *  - Kullanıcının seçtiği widget'ları (dashboard-config-store.js), seçtiği
 *    sırada ve renkte çizmek
 *  - "Düzenle" modunda: widget-registry.js'teki TÜM olası veri kaynaklarını
 *    listeleyip ekle/çıkar/sırala/renklendir arayüzü sunmak
 *  - Bluetooth bağlıyken görünür widget'ların PID'lerini sırayla (ELM327
 *    yarı çift yönlü olduğu için paralel değil, ardışık) sorgulayıp
 *    güncellemek
 *  - Aracın desteklemediği PID'lerin widget'larını otomatik gizlemek
 *
 * Veri kaynağı KATALOĞU: obd/widget-registry.js (neler mevcut).
 * Kullanıcı SEÇİMİ: core/dashboard-config-store.js (kullanıcı ne seçti).
 * Bu dosya yalnızca ikisini birleştirip ÇİZER - Single Responsibility.
 * ---------------------------------------------------------------------------
 */

import '../ui/components/gauge.js';
import { mountClockWeatherCard, unmountClockWeatherCard, refreshWeatherNow } from './components/clock-weather-card.js';
import { registerRefreshHandler } from '../core/refresh-registry.js';
import { renderEditModePanel } from './dashboard-edit-panel.js';
import { micButtonMarkup } from './voice-button.js';
import { iconMarkup } from './icons.js';
import { queryPid, queryPidPair } from '../obd/elm327.js';
import { readLitersPerHour, estimateLitersPer100Km, canEstimateFuel } from '../fuel/instant-consumption.js';
import { getActiveView } from '../core/view-router.js';
import { getWidgetDefinition, GEAR_WIDGET } from '../obd/widget-registry.js';
import { isGearFeatureOn, onGearChange } from '../core/gear-advisor.js';
import { getState as getBluetoothState, onStateChange, tryAutoConnect, scanAndConnectElm } from '../bluetooth/bluetooth-manager.js';
import { getEcuStatus, onEcuStatusChange, requestEcuRetry } from '../obd/ecu-connection-store.js';
import { onVehicleInfoChange } from '../core/vehicle-info-store.js';
import { setLivePidValue } from '../core/vehicle-live-data-store.js';
import { getUnits, onUnitsChange } from '../core/units-store.js';
import { formatDistanceOrSpeed, formatTemperature } from '../core/unit-conversion.js';
import { getDashboardConfig, onDashboardConfigChange } from '../core/dashboard-config-store.js';
import { logWarn } from '../core/logger.js';

/** @type {number} PID döngüsü tamamlandıktan sonraki bekleme (ms). Çok sık sorgu ELM327'yi tıkar. */
const POLL_INTERVAL_MS = 15;

/** Her turda okunan hızlı PID'ler (devir, hız, yük, gaz). Diğerleri (yavaş) her turda SIRAYLA yalnızca biri
 *  okunur: eskiden 5 turda bir hepsi birden okunuyor, gösterge o turda donup sonra bir anda atlıyordu. */
const FAST_PIDS = new Set(['0C', '0D', '04', '11']);
/** En çok izlenen iki değer (devir, hız): turun ORTASINDA bir kez daha okunur, güncelleme sıklığı ~2 katına çıkar. */
const HOT_PIDS = new Set(['0C', '0D']);

/** Bir tur için okuma sırası: widget listesi + ortada sıcak PID'lerin ikinci okuması. */
function buildPassOrder(widgets) {
  // Devir ve hız art arda okunur: çoklu sorguyu desteklemeyen araçta araya başka okuma girerse ikisi farklı ana
  // ait sayılıyor ve vites hesaplanamıyordu. Hız (0D) panelde olmasa da okunur (navigasyon, uyarı, yolculuk kaydı).
  const hot = ['0C', '0D']
    .map((pid) => widgets.find((w) => w.pid === pid) ?? (pid === '0D' || isGearFeatureOn() ? { pid, synthetic: true } : null))
    .filter(Boolean);
  const rest = widgets.filter((w) => !HOT_PIDS.has(w.pid));
  const order = [...hot, ...rest];
  // Vites hesabı motor yükünü de ara sıra ister (panelde olmasa bile).
  if (isGearFeatureOn() && !widgets.some((w) => w.pid === '04') && passCounter % 3 === 0) order.push({ pid: '04', synthetic: true });
  if (rest.length > 1) order.splice(Math.ceil(order.length / 2), 0, ...hot);
  return order;
}
let passCounter = 0;
let slowCursor = 0;
/** Yavaş widget'lardan en az bir kez denenenler (desteklenmeyen PID ilk-okuma önceliğini kilitlemesin). */
const slowTried = new Set();

/** @type {boolean} Poll döngüsünün aktif olup olmadığı (bağlantı koptuğunda durdurulur). */
let pollingActive = false;

/** @type {number} Her startPolling() çağrısında artar; eski döngü kendi numarası eskiyince kendiliğinden biter.
 * (Bağlantı kısa süre kopup geri gelince iki döngünün aynı anda çalışmasını önler.) */
let pollGeneration = 0;

/** @type {Map<string, number>} PID -> son başarılı okuma zamanı (ms). Gösterge "bayat" durumu için. */
const lastUpdateAt = new Map();

/** @type {number} Bu süre (ms) yeni değer gelmezse gösterge soluk (bayat) gösterilir. */
const STALE_AFTER_MS = 6000;

/** @type {ReturnType<typeof setInterval>|null} */
let staleTimer = null;

/** @type {boolean} Şu an "Düzenle" modunda mıyız. */
let editMode = false;

/** @type {HTMLElement|null} */
let viewContainer = null;

/** @type {string[]} En son bilinen desteklenen PID listesi (görünürlük hesabı için). */
let lastSupportedPids = [];

/**
 * Panel görünümünü başlatır. app-init.js tarafından bir kez çağrılır.
 */
export function initDashboardView() {
  viewContainer = document.querySelector('[data-view="dashboard"]');
  if (!viewContainer) {
    logWarn('dashboard-view', 'Dashboard konteyneri bulunamadı');
    return;
  }

  render();

  // "Kaydırarak yenile" - göstergeler zaten sürekli anlık okunuyor (poll
  // döngüsü), yenilenebilecek ANLAMLI tek şey 15 dakikalık önbellekli hava
  // durumu - onu önbelleği atlayarak yeniden çeker.
  registerRefreshHandler('dashboard', refreshWeatherNow);

  onVehicleInfoChange((info) => {
    lastSupportedPids = info.supportedPids;
    if (!editMode) applySupportedPidVisibility();
  });

  onUnitsChange(() => { if (!editMode) render(); });
  onDashboardConfigChange(() => { if (!editMode) render(); });

  onStateChange((btState) => {
    if (btState.status === 'connected') {
      if (!pollingActive) void startPolling();
    } else {
      pollingActive = false;
    }
    updateConnectionChip();
    refreshGaugeStates();
  });
  onEcuStatusChange(() => updateConnectionChip());

  let gearShown = isGearFeatureOn();
  onGearChange(({ active, gear, advice }) => {
    showGearAdvice(active ? advice : null);
    if (active && gear !== null) pushGaugeValue(GEAR_WIDGET, gear, '');
    else if (lastUpdateAt.delete(GEAR_WIDGET)) refreshGaugeStates(); // debriyaj/boş vites: "--"
    if (gearShown !== isGearFeatureOn()) { gearShown = isGearFeatureOn(); if (!editMode) applySupportedPidVisibility(); }
  });

  if (!staleTimer) staleTimer = setInterval(refreshGaugeStates, 2000);

  if (getBluetoothState().status === 'connected') {
    void startPolling();
  }
  setInterval(ensurePolling, 5000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') ensurePolling(); });
}

/** Vites kartı: öneri varken yanıp söner ve hedef vitesi gösterir. */
function showGearAdvice(advice) {
  const card = viewContainer?.querySelector(`[data-pid-card="${GEAR_WIDGET}"]`);
  if (!card) return;
  card.classList.toggle('sda-gear-up', advice?.type === 'up');
  card.classList.toggle('sda-gear-down', advice?.type === 'down');
  const text = advice ? `${advice.type === 'up' ? '▲' : '▼'} ${advice.gear}` : '';
  if (card.dataset.gearTip !== text) card.dataset.gearTip = text;
}

/**
 * Bağlantı durumu rozetini (Bluetooth + ECU) yerinde günceller; tam yeniden çizim gerektirmez.
 */
function updateConnectionChip() {
  const el = viewContainer?.querySelector('[data-conn-chip]');
  if (!el) return;

  const bt = getBluetoothState();
  const ecu = getEcuStatus();
  let tone = 'off';
  let text = 'Araç bağlı değil';
  let action = true;

  if (bt.status === 'connecting') { tone = 'busy'; text = 'Araca bağlanılıyor…'; action = false; }
  else if (bt.status === 'reconnecting') { tone = 'busy'; text = 'Bağlantı yeniden kuruluyor…'; action = false; }
  else if (bt.status === 'connected') {
    action = false;
    if (ecu.status === 'connected') {
      tone = bt.quality === 'weak' ? 'warn' : 'ok';
      text = bt.quality === 'weak' ? 'Sinyal zayıf - veri gecikebilir' : 'Canlı veri';
    } else if (ecu.status === 'failed') {
      tone = 'warn';
      text = ecu.hint ?? 'Araç yanıt vermiyor';
      action = true;
    } else {
      tone = 'busy';
      text = 'Adaptör bağlı - araç aranıyor…';
    }
  }

  el.dataset.tone = tone;
  el.querySelector('[data-conn-text]').textContent = text;
  const button = el.querySelector('[data-conn-action]');
  button.hidden = !action;
  button.textContent = bt.status === 'connected' ? 'Yeniden dene' : 'Bağlan';
}

/**
 * Göstergelerin "canlı / bayat / veri yok" durumunu günceller.
 */
function refreshGaugeStates() {
  if (!viewContainer || editMode) return;
  const connected = getBluetoothState().status === 'connected';
  const now = Date.now();
  viewContainer.querySelectorAll('[data-pid-card]').forEach((card) => {
    const pid = card.getAttribute('data-pid-card');
    const gauge = card.querySelector('sda-gauge');
    if (!gauge) return;
    const last = lastUpdateAt.get(pid);
    let state = 'nodata';
    if (last !== undefined) state = connected && now - last < STALE_AFTER_MS ? 'live' : 'stale';
    if (gauge.getAttribute('state') !== state) gauge.setAttribute('state', state);
  });
}

/**
 * Gösterge değerini ve durumunu günceller.
 */
function pushGaugeValue(pid, value, unit) {
  lastUpdateAt.set(pid, Date.now());
  const gauge = viewContainer?.querySelector(`[data-pid-card="${pid}"] sda-gauge`);
  if (!gauge) return;
  if (unit !== undefined && gauge.getAttribute('unit') !== unit) gauge.setAttribute('unit', unit);
  gauge.setAttribute('value', String(value));
  if (gauge.getAttribute('state') !== 'live') gauge.setAttribute('state', 'live');
}

/**
 * Görünüm modunu (normal <-> düzenle) günceller ve yeniden çizer.
 */
function render() {
  if (!viewContainer) return;
  unmountClockWeatherCard(); // her yeniden çizimden önce eski zamanlayıcı/aboneliği temizle - sızıntı önleme.

  // Yatayda gösterge sayfaları ekranı doldurur (kaydırma yok); Düzenle modunda normal akış.
  viewContainer.classList.toggle('sda-dash--paged', !editMode);

  viewContainer.innerHTML = `
    <div class="sda-dash-head">
    <div data-clock-weather></div>
    <div class="sda-dash-row" style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px;">
      <div class="sda-conn-chip" data-conn-chip data-tone="off">
        <span class="sda-conn-chip__dot"></span>
        <span data-conn-text>Araç bağlı değil</span>
        <button type="button" data-conn-action class="sda-conn-chip__btn">Bağlan</button>
      </div>
      ${micButtonMarkup()}
      <button type="button" data-toggle-edit class="sda-btn sda-btn--ghost">
        ${editMode ? iconMarkup('done', { size: 18 }) + '<span>Bitti</span>' : iconMarkup('edit', { size: 18 }) + '<span>Düzenle</span>'}
      </button>
    </div>
    </div>
    <div data-content></div>
  `;

  // Saat/hava durumu kartı Düzenle modunda GÖSTERİLMEZ - o ekran yalnızca
  // widget seçimine odaklanmalı, dikkat dağıtmamalı.
  if (!editMode) {
    const clockContainer = viewContainer.querySelector('[data-clock-weather]');
    if (clockContainer) mountClockWeatherCard(clockContainer);
  }

  viewContainer.querySelector('[data-toggle-edit]')?.addEventListener('click', () => {
    editMode = !editMode;
    render();
  });

  viewContainer.querySelector('[data-conn-action]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      if (getBluetoothState().status === 'connected') { requestEcuRetry(); return; }
      const ok = await tryAutoConnect();
      if (!ok && getBluetoothState().status !== 'connected') await scanAndConnectElm();
    } catch (error) {
      logWarn('dashboard-view', 'Elle bağlanma başarısız', error);
    } finally {
      button.disabled = false;
      updateConnectionChip();
    }
  });
  updateConnectionChip();

  const content = viewContainer.querySelector('[data-content]');
  if (editMode) {
    renderEditModePanel(content, () => viewContainer?.querySelector('[data-content]'));
  } else {
    renderNormalMode(content);
    applySupportedPidVisibility();
  }
}

/**
 * Normal modu çizer: kullanıcının seçtiği widget'ları sırayla, kendi
 * renkleriyle gösterir.
 * @param {HTMLElement} content
 */
function renderNormalMode(content) {
  const config = getDashboardConfig();

  if (config.widgets.length === 0) {
    content.innerHTML = `
      <div class="sda-empty-state">
        <p class="sda-empty-state__title">Panel boş</p>
        <p>Sağ üstteki "Düzenle" ile göstermek istediğin verileri seç.</p>
      </div>
    `;
    return;
  }

  // Göstergeler SAYFALARA bölünür: yatayda her sayfa 3 sütun x 2 satırlık bir
  // ızgara (büyük gösterge 2 satır kaplar) ve sayfalar yatay kaydırılır;
  // dikeyde sayfa kutuları "display: contents" olduğundan tek ızgara gibi akar.
  const pagesEl = document.createElement('div');
  pagesEl.className = 'sda-grid sda-dash-pages';

  config.widgets.forEach((instance, index) => {
    const def = getWidgetDefinition(instance.pid);
    if (!def) return; // Kayıt dışı kalmış bir PID varsa sessizce atla.

    const isPrimary = index === 0 && !instance.gaugeSize;
    const size = instance.gaugeSize || (isPrimary ? 'lg' : 'md');

    const card = document.createElement('div');
    card.className = `sda-card sda-card--elevated sda-gauge-card--${instance.gaugeSize || 'md'}`;
    card.setAttribute('data-pid-card', def.pid);
    // DÜZELTME: <sda-gauge> kendi içinde inline-flex olduğu için, kartın
    // kendisi ortalamadıkça geniş (grid) kartlarda sola yapışık duruyordu -
    // "göstergeler ortalı değil" şikayetinin sebebi buydu.
    card.style.cssText = 'display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; overflow:hidden;';
    card.classList.add('sda-gauge-card');
    if (size === 'lg') {
      card.classList.add('sda-dash-lg');
      card.style.gridColumn = '1 / -1';
    }

    const gauge = document.createElement('sda-gauge');
    const minDisplay = convertForDisplay(def, def.min);
    const maxDisplay = convertForDisplay(def, def.max);
    gauge.setAttribute('label', def.label);
    gauge.setAttribute('unit', minDisplay.unit);
    gauge.setAttribute('min', String(minDisplay.value));
    gauge.setAttribute('max', String(maxDisplay.value));
    gauge.setAttribute('size', size);
    gauge.setAttribute('variant', instance.gaugeStyle || 'analog-modern');
    gauge.setAttribute('state', 'nodata');
    if (def.dangerAbove !== undefined) {
      gauge.setAttribute('danger-above', String(convertForDisplay(def, def.dangerAbove).value));
    }
    // DÜZELTME: colorHue null olduğunda (kullanıcı hiç özelleştirmediyse)
    // önceden hiç color-hue özniteliği set edilmiyordu, bu yüzden gösterge
    // temanın TEK genel rengini (--sda-accent) kullanıyordu - "ilk açılışta
    // hepsi aynı renk" şikayetinin sebebi buydu. Artık Düzenle ekranındaki
    // önizlemeyle AYNI mantık: colorHue yoksa widget'ın kendi defaultColorHue'su kullanılır.
    gauge.setAttribute('color-hue', String(instance.colorHue ?? def.defaultColorHue));

    card.appendChild(gauge);
    pagesEl.appendChild(card);
  });

  content.innerHTML = '';
  content.appendChild(pagesEl);
  repaginate();
}

/** Bir yatay sayfadaki gösterge yuvası sayısı (3 sütun x 2 satır; büyük gösterge 2 yuva kaplar). */
const PAGE_SLOTS = 6;

/**
 * Görünür (desteklenen) kartları sayfalara yeniden böler. Araç bazı PID'leri desteklemiyorsa o kartlar
 * gizlenir; sayfalar boşluk kalmadan yeniden dolsun diye keşiften sonra da çağrılır.
 */
function repaginate() {
  const content = viewContainer?.querySelector('.sda-dash-pages')?.parentElement;
  const pagesEl = content?.querySelector('.sda-dash-pages');
  if (!content || !pagesEl) return;

  const cards = [...pagesEl.querySelectorAll('[data-pid-card]')];
  pagesEl.innerHTML = '';
  let pageEl = null;
  let used = 0;
  for (const card of cards) {
    if (card.style.display === 'none') {
      (pageEl ?? pagesEl).appendChild(card); // gizli kart; yuva harcamaz
      continue;
    }
    const cost = card.classList.contains('sda-dash-lg') ? 2 : 1;
    if (!pageEl || used + cost > PAGE_SLOTS) {
      pageEl = document.createElement('div');
      pageEl.className = 'sda-dash-page';
      pagesEl.appendChild(pageEl);
      used = 0;
    }
    used += cost;
    pageEl.appendChild(card);
  }
  // Başta kalan gizli kartlar (henüz sayfa yokken eklenenler) ilk sayfaya taşınır.
  pagesEl.querySelectorAll(':scope > [data-pid-card]').forEach((c) => {
    if (!pageEl) { pageEl = document.createElement('div'); pageEl.className = 'sda-dash-page'; pagesEl.appendChild(pageEl); }
    pageEl.appendChild(c);
  });
  mountPageDots(content, pagesEl);
}

/**
 * Yatay modda sayfa noktalarını kurar ve kaydırmayla senkronlar. Tek sayfa
 * varsa nokta gösterilmez. Yeniden çağrılırsa eski noktalar/dinleyici temizlenir.
 * @param {HTMLElement} content
 * @param {HTMLElement} pagesEl
 */
function mountPageDots(content, pagesEl) {
  content.querySelectorAll('.sda-dash-dots').forEach((d) => d.remove());
  if (pagesEl._dotSync) pagesEl.removeEventListener('scroll', pagesEl._dotSync);
  pagesEl._dotSync = null;
  const count = pagesEl.children.length;
  if (count < 2) return;

  const dots = document.createElement('div');
  dots.className = 'sda-dash-dots';
  dots.innerHTML = Array.from({ length: count }, (_, i) =>
    `<button type="button" class="sda-dash-dot" data-dot="${i}" aria-label="Sayfa ${i + 1}"></button>`).join('');
  content.appendChild(dots);

  const sync = () => {
    const w = pagesEl.clientWidth || 1;
    const active = Math.min(count - 1, Math.round(pagesEl.scrollLeft / w));
    dots.querySelectorAll('.sda-dash-dot').forEach((d, i) => {
      if (i === active) d.setAttribute('aria-current', 'true');
      else d.removeAttribute('aria-current');
    });
  };
  pagesEl._dotSync = sync;
  pagesEl.addEventListener('scroll', sync, { passive: true });
  dots.addEventListener('click', (event) => {
    const dot = event.target.closest('[data-dot]');
    if (!dot) return;
    pagesEl.scrollTo({ left: Number(dot.getAttribute('data-dot')) * pagesEl.clientWidth, behavior: 'smooth' });
  });
  sync();
}

/**
 * Aracın desteklemediği PID'lere ait kartları gizler. Boş liste (henüz
 * keşif yapılmadıysa) durumunda hiçbir kart gizlenmez.
 */
function applySupportedPidVisibility() {
  if (!viewContainer || (lastSupportedPids.length === 0 && isGearFeatureOn())) return;

  viewContainer.querySelectorAll('[data-pid-card]').forEach((card) => {
    const pid = card.getAttribute('data-pid-card');
    const def = getWidgetDefinition(pid);
    const requiredPids = def?.requiresPids ?? [pid];
    const supported = (lastSupportedPids.length === 0 || requiredPids.every((p) => lastSupportedPids.includes(p)))
      && (pid !== GEAR_WIDGET || isGearFeatureOn())
      && (pid !== 'CALC_L100' || lastSupportedPids.length === 0 || canEstimateFuel());
    card.hidden = !supported;
    // Kartın satır içi display:flex değeri hidden özniteliğini ezdiği için gizleme display ile de yapılır.
    card.style.display = supported ? 'flex' : 'none';
  });
  repaginate();
}

/**
 * Sürekli poll döngüsünü başlatır. ELM327 yarı çift yönlü olduğundan
 * PID'ler PARALEL değil, ardışık (sıralı await) sorgulanır. Her turda
 * güncel widget listesi tekrar okunur - kullanıcı düzenleme yaparken
 * döngü otomatik uyum sağlar.
 */
/** Okuma turunun son başladığı an: döngü takılırsa bekçi yenisini başlatır. */
let loopAt = 0;
const LOOP_STALL_MS = 30000;
let idleSince = 0;

/** Araç bağlıyken veri akışı durmuşsa (arka plandan dönüş, takılan döngü, yarım kalan araç el sıkışması) toparlar. */
function ensurePolling() {
  if (getBluetoothState().status !== 'connected') { idleSince = 0; return; }
  if (!pollingActive || Date.now() - loopAt > LOOP_STALL_MS) void startPolling();
  const status = getEcuStatus().status;
  if (status !== 'idle') { idleSince = 0; return; }
  idleSince ||= Date.now();
  if (Date.now() - idleSince > 15000) { idleSince = 0; requestEcuRetry(); }
}

async function startPolling() {
  pollingActive = true;
  const generation = ++pollGeneration;
  const alive = () => pollingActive && generation === pollGeneration;

  while (alive()) {
    loopAt = Date.now();
    try {
    // ELM327 başlatma/araç el sıkışması sürerken PID sorgusu gönderme: AT komutlarının arasına
    // karışıp hem başlatmayı hem okumaları bozar.
    const ecuStatus = getEcuStatus().status;
    if (ecuStatus === 'idle' || ecuStatus === 'handshaking') {
      await sleep(400);
      continue;
    }

    const config = getDashboardConfig();
    let successes = 0;
    passCounter += 1;

    // Bu turda okunacak tek yavaş widget (sırayla); henüz hiç okunmamış olanlar önceliklidir.
    const isSupported = (w) => {
      const d = getWidgetDefinition(w.pid);
      return !!d && (lastSupportedPids.length === 0 || (d.requiresPids ?? [d.pid]).every((p) => lastSupportedPids.includes(p)));
    };
    const slowWidgets = config.widgets.filter((w) => !FAST_PIDS.has(w.pid) && w.pid !== GEAR_WIDGET && isSupported(w));
    const neverRead = slowWidgets.find((w) => !slowTried.has(w.pid));
    const slowPick = neverRead ?? (slowWidgets.length ? slowWidgets[slowCursor++ % slowWidgets.length] : null);

    if (slowPick) slowTried.add(slowPick.pid);

    const pairSkip = new Set();
    const order = buildPassOrder(config.widgets);
    for (const instance of order) {
      // Düzenleme modu yalnızca Panel açıkken okumayı durdurur; başka ekrana geçilince veri kesilmesin.
      if (!alive() || (editMode && getActiveView() === 'dashboard')) break;
      const def = getWidgetDefinition(instance.pid);
      if (!def) continue;
      // Araçta desteklenmeyen PID'i sorgulamak her turda zaman aşımı/boş yanıtla akışı yavaşlatır.
      if (lastSupportedPids.length > 0 && !(def.requiresPids ?? [def.pid]).every((p) => lastSupportedPids.includes(p))) continue;
      // Yavaş değişen değerler (sıcaklık, yakıt, voltaj) her turda sorgulanmaz; hızlı değerler anlık kalır.
      if (!FAST_PIDS.has(def.pid) && instance !== slowPick) continue;

      try {
        if (def.requiresPids) {
          const calculated = await queryCalculatedWidget(def.pid);
          if (calculated) {
            pushGaugeValue(def.pid, calculated.value, calculated.unit);
            successes += 1;
          }
          continue;
        }

        // Devir + hız: ikisi de panelde varsa TEK istekte okunur (yarı sürede iki değer).
        if (HOT_PIDS.has(def.pid)) {
          if (pairSkip.has(def.pid)) { pairSkip.delete(def.pid); continue; }
          const partner = def.pid === '0C' ? '0D' : '0C';
          if (order.some((w) => w.pid === partner)) {
            const pair = await queryPidPair('0C', '0D');
            if (pair) {
              applyPidResult('0C', pair.a);
              applyPidResult('0D', pair.b);
              pairSkip.add(partner);
              successes += 2;
              continue;
            }
          }
        }

        const result = await queryPid(def.pid);
        if (result) {
          applyPidResult(def.pid, result);
          successes += 1;
        }
      } catch (error) {
        // Tek bir PID zaman aşımına uğrarsa döngünün tamamı durmamalı.
        logWarn('dashboard-view', `PID okunamadı: ${def.pid}`, error);
      }
    }
    // Hiç değer gelmediyse (kontak kapalı / araç yanıtsız) adaptörü boşuna yormadan yavaşla. Arka planda
    // Android zamanlayıcıları seyreltir (dakikada bire kadar): veri akıyorsa beklemeden sürülür, hızı adaptör belirler.
    if (successes === 0) await sleep(1500);
    else if (!document.hidden) await sleep(POLL_INTERVAL_MS);
    } catch (error) {
      // Beklenmedik bir hata döngüyü öldürmesin: gösterge ve vites bağlantı yenilenene dek duruyordu.
      logWarn('dashboard-view', 'Okuma turu başarısız', error);
      await sleep(1000);
    }
  }
}

/** Okunan ham değeri canlı depoya yazar ve göstergeyi (kullanıcının birim tercihine çevirerek) günceller. */
function applyPidResult(pid, result) {
  const def = getWidgetDefinition(pid);
  if (!def) return;
  setLivePidValue(pid, result.value, result.unit);
  const display = convertForDisplay(def, result.value);
  pushGaugeValue(pid, display.value, display.unit);
}

/**
 * Ham tek bir PID yerine BİRDEN FAZLA PID'den türetilmiş widget değerlerini
 * hesaplar (bkz. obd/widget-registry.js `requiresPids`). Şu an tek türetilmiş
 * widget "Anlık Tüketim" - yeni bir tane eklemek buraya bir dal eklemek kadar basittir.
 * @param {string} pid
 * @returns {Promise<{value: number, unit: string}|null>}
 */
async function queryCalculatedWidget(pid) {
  if (pid !== 'CALC_L100') return null;

  const litersPerHour = await readLitersPerHour();
  const speed = await queryPid('0D');
  if (litersPerHour === null || !speed) return null;

  const per100Km = estimateLitersPer100Km(litersPerHour, speed.value);

  // Araç dururken/rölantideyken L/100km anlamsız (sonsuza yaklaşır) - bu
  // durumda saatlik tüketime (L/h) düşülür, birim de buna göre değişir.
  return per100Km !== null
    ? { value: per100Km, unit: 'L/100km' }
    : { value: litersPerHour, unit: 'L/h' };
}

/**
 * Ham metrik bir değeri kullanıcının Ayarlar ekranından seçtiği birim
 * tercihine göre görüntülenecek değere çevirir.
 * @param {import('../obd/widget-registry.js').WidgetDefinition} def
 * @param {number} rawValue
 * @returns {{value: number, unit: string}}
 */
function convertForDisplay(def, rawValue) {
  const units = getUnits();
  if (def.unitKind === 'speed') return formatDistanceOrSpeed(rawValue, units.distance, def.unit);
  if (def.unitKind === 'temp') return formatTemperature(rawValue, units.temperature);
  return { value: rawValue, unit: def.unit };
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
