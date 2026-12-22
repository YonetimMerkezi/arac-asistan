/**
 * settings-view.js
 * ---------------------------------------------------------------------------
 * Ayarlar ekranı: tema, birim, ses, Bluetooth cihaz eşleştirme, ortalama hız
 * koridoru ekleme.
 *
 * Bu dosya yalnızca UI/etkileşim mantığını içerir; gerçek durum yönetimi
 * ilgili store/servis dosyalarında (theme-manager.js, units-store.js, vb.)
 * kalır - Single Responsibility.
 * ---------------------------------------------------------------------------
 */

import { getThemeSettings, setThemeMode, setThemePackage } from '../core/theme-manager.js';
import { THEME_PACKAGES } from '../core/theme-packages.js';
import { iconMarkup } from './icons.js';
import { getUnits, setUnits } from '../core/units-store.js';
import { isMuted, setMuted } from '../voice/tts.js';
import {
  scanAndConnectElm,
  disconnect as disconnectBluetooth,
  getState as getBluetoothState,
  onStateChange as onBluetoothStateChange,
} from '../bluetooth/bluetooth-manager.js';
import { getLastPosition } from '../core/gps-tracker.js';
import { bindBackgroundServiceToggle, bindKeepAwakeToggle, bindOwnerNameInput, bindBootNotificationToggle, bindVehicleMarkerShapeSelector } from './settings-preferences-panel.js';
import { bindBackupPanel } from './settings-backup-panel.js';
import { updatePanelMarkup, bindUpdatePanel } from './settings-update-panel.js';
import { gearPanelMarkup, bindGearPanel } from './settings-gear-panel.js';
import { isContinuousListening, setContinuousListening } from '../voice/stt.js';
import { beepPanelMarkup, bindBeepPanel } from './settings-beep-panel.js';
import { mountGpsDetailCard } from './components/gps-detail-card.js';
import { bindGreetingPanel } from './settings-greeting-panel.js';
import { createCorridor, listCorridors, deleteCorridor } from '../data/corridor-repository.js';
import { refreshCorridors } from '../maps/average-speed-corridor.js';
import { getEcuStatus, onEcuStatusChange } from '../obd/ecu-connection-store.js';
import { openDiagnosticsLogModal } from './diagnostics-log-view.js';
import { logWarn } from '../core/logger.js';
import { escapeHtml } from '../core/html.js';
import { getGooglePlacesKey, setGooglePlacesKey, hasGooglePlaces, getGoogleUsage, GOOGLE_LIMITS } from '../maps/google-places.js';
import { getGoogleRoutesUsage, getGoogleRoutesProblem, resetGoogleRoutesProblem, GOOGLE_ROUTES_PRO_LIMIT, GOOGLE_ROUTES_BASIC_LIMIT } from '../maps/google-routes.js';
import { getGoogleTilesUsage, getGoogleTilesProblem, resetGoogleTilesState, GOOGLE_TILES_MONTHLY_LIMIT } from '../maps/google-map-tiles.js';
import { getTomTomKey, setTomTomKey, hasTomTom, getTomTomUsage, TOMTOM_DAILY_LIMIT } from '../maps/tomtom-places.js';
import { sectionMarkup, groupMarkup, rowMarkup, switchMarkup, segMarkup, setSwitch, bindSwitchRows } from './settings-ui.js';

/**
 * Ayarlar görünümünü başlatır.
 */
function bindGoogleKey(container) {
  const input = container.querySelector('[data-google-key-input]');
  const status = container.querySelector('[data-google-key-status]');
  if (!input) return;
  const show = () => {
    if (!status) return;
    if (!hasGooglePlaces()) { status.textContent = 'Anahtar girilmedi; arama, rota ve harita OpenStreetMap/TomTom ile yapılıyor.'; return; }
    const p = getGoogleUsage();
    const r = getGoogleRoutesUsage();
    const lines = [
      `Bu ay - arama önerisi ${p.ac}/${GOOGLE_LIMITS.ac}, yer konumu ${p.details}/${GOOGLE_LIMITS.details}, metin araması ${p.text}/${GOOGLE_LIMITS.text}, yakındakiler ${p.nearby}/${GOOGLE_LIMITS.nearby}`,
      `Rota: trafikli ${r.pro}/${GOOGLE_ROUTES_PRO_LIMIT}, trafiksiz ${r.basic}/${GOOGLE_ROUTES_BASIC_LIMIT} · Harita karosu ${getGoogleTilesUsage()}/${GOOGLE_TILES_MONTHLY_LIMIT}`,
      'Sınırlar Google\'ın aylık ücretsiz kotasının altındadır; dolunca o özellik ay sonuna kadar diğer kaynaklarla devam eder.',
    ];
    const problems = [getGoogleRoutesProblem(), getGoogleTilesProblem()].filter(Boolean);
    status.textContent = [...problems.map((x) => `⚠ ${x}`), ...lines].join('\n');
  };
  status?.style.setProperty('white-space', 'pre-line');
  input.value = getGooglePlacesKey();
  show();
  input.addEventListener('change', () => {
    setGooglePlacesKey(input.value);
    // Yeni anahtar: önceki "API kapalı" işaretleri ve eski harita oturumu geçersiz.
    resetGoogleRoutesProblem();
    resetGoogleTilesState();
    show();
  });
}

function bindTomTomKey(container) {
  const input = container.querySelector('[data-tomtom-key-input]');
  const status = container.querySelector('[data-tomtom-key-status]');
  if (!input) return;
  const show = () => { if (status) status.textContent = hasTomTom() ? `TomTom araması açık. Bugün ${getTomTomUsage()} / ${TOMTOM_DAILY_LIMIT} istek.` : 'Anahtar girilmedi.'; };
  input.value = getTomTomKey();
  show();
  input.addEventListener('change', () => { setTomTomKey(input.value); show(); });
}

export function initSettingsView() {
  const container = document.querySelector('[data-view="settings"]');
  if (!container) {
    logWarn('settings-view', 'Ayarlar konteyneri bulunamadı');
    return;
  }

  render(container);

  onBluetoothStateChange(() => renderDeviceSection(container));
  onEcuStatusChange(() => renderDeviceSection(container));
}

/**
 * @param {HTMLElement} container
 */
function render(container) {
  const theme = getThemeSettings();
  const units = getUnits();
  const muted = isMuted();

  const pkgTiles = THEME_PACKAGES.map((pkg) => {
    const [main, sub] = String(pkg.label).split(' (');
    return `
      <button type="button" data-package="${pkg.id}" class="sda-pkg">
        <span class="sda-pkg__sw" style="background:linear-gradient(135deg, hsl(${pkg.accentHue} 90% 60%) 50%, hsl(${pkg.accentHue2 ?? pkg.accentHue} 70% 55%) 50%);"></span>
        <span>${main}${sub ? `<small>${sub.replace(')', '')}</small>` : ''}</span>
      </button>`;
  }).join('');

  const chips = [
    ['set-car', 'Araç', 'bluetooth'],
    ['set-look', 'Görünüm', 'palette'],
    ['set-voice', 'Asistan', 'sound'],
    ['set-app', 'Uygulama', 'system'],
    ['set-data', 'Veri', 'backup'],
  ].map(([id, label, icon]) => `<button type="button" class="sda-set-chip" data-jump="${id}">${iconMarkup(icon, { size: 15 })}${label}</button>`).join('');

  container.innerHTML = `
    <nav class="sda-set-chips" aria-label="Ayar bölümleri">${chips}</nav>

    ${sectionMarkup('set-car', 'Araç Bağlantısı', 'bluetooth', `
      <div data-device-section></div>
      ${groupMarkup(`
        <button type="button" data-open-log class="sda-set-row sda-set-row--btn">
          <span class="sda-set-row__icon">${iconMarkup('info', { size: 20 })}</span>
          <span class="sda-set-row__text">
            <span class="sda-set-row__title" style="display:block;">Bağlantı günlüğü</span>
            <span class="sda-set-row__desc" style="display:block;">Bağlantı sorunlarında ayrıntıları görün</span>
          </span>
          <span class="sda-set-row__icon" style="color:var(--sda-text-muted);">${iconMarkup('chevron', { size: 20 })}</span>
        </button>`)}
      <div data-gps-detail></div>
      ${gearPanelMarkup()}
    `)}

    ${sectionMarkup('set-look', 'Görünüm ve Birimler', 'palette', groupMarkup(`
      ${rowMarkup({
        title: 'Tema', stack: true,
        desc: 'Otomatik: gündüz açık, gece koyu',
        control: segMarkup('data-theme', [['system', 'Sistem'], ['dark', 'Koyu'], ['light', 'Açık'], ['auto', 'Otomatik']]),
      })}
      ${rowMarkup({ title: 'Renk paketi', stack: true, control: `<div class="sda-pkg-grid">${pkgTiles}</div>` })}
      ${rowMarkup({
        title: 'Mesafe ve hız',
        control: `<div class="sda-seg sda-seg--inline">
          <button type="button" data-distance="km" class="sda-seg__btn">km</button>
          <button type="button" data-distance="mi" class="sda-seg__btn">mil</button></div>`,
      })}
      ${rowMarkup({
        title: 'Sıcaklık',
        control: `<div class="sda-seg sda-seg--inline">
          <button type="button" data-temp="c" class="sda-seg__btn">°C</button>
          <button type="button" data-temp="f" class="sda-seg__btn">°F</button></div>`,
      })}
    `))}

    ${sectionMarkup('set-voice', 'Sesli Asistan', 'sound', groupMarkup(`
      ${rowMarkup({ title: 'Sesli asistan', desc: 'Uyarılar ve yönlendirmeler sesli okunur', isSwitch: true, control: switchMarkup('data-sound-toggle') })}
      ${rowMarkup({ title: 'Sürekli dinle', desc: 'Kapalıyken komut için mikrofon düğmesine dokunun. Açıkken araca bağlıyken "asistan" diye başlayan sözler dinlenir; Android her birkaç saniyede bir dinleme sesi çalar', isSwitch: true, control: switchMarkup('data-continuous-toggle') })}
      ${rowMarkup({
        title: 'İsminiz', stack: true,
        desc: 'Karşılamada ve komutlarda bu isimle hitap edilir',
        control: '<input type="text" data-owner-name-input class="sda-select" placeholder="İsminiz">',
      })}
      ${rowMarkup({ title: 'Karşılama mesajı sesli okunsun', isSwitch: true, control: switchMarkup('data-greeting-spoken-toggle') })}
      <details class="sda-set-details">
        <summary>Karşılamada neler söylensin?</summary>
        <div data-greeting-fields-list></div>
      </details>
    `) + beepPanelMarkup())}

    ${sectionMarkup('set-app', 'Uygulama', 'system', groupMarkup(`
      ${rowMarkup({ title: 'Otomatik bağlantı', desc: 'Ekran kilitliyken veya arka plandayken de araç bağlantısı ve sesli uyarılar korunmaya çalışılır (pili daha çok tüketir)', isSwitch: true, control: switchMarkup('data-bg-service-toggle') })}
      ${rowMarkup({ title: 'Telefon açılışında bildirim', desc: '"Araca bağlanmak için dokunun" bildirimi gösterilir. Android kısıtlaması nedeniyle tamamen kendiliğinden açılamaz', isSwitch: true, control: switchMarkup('data-boot-notification-toggle') })}
      ${rowMarkup({ title: 'Ekran açık kalsın', desc: 'Uygulama açıkken ekran kararmaz (pili daha çok tüketir)', isSwitch: true, control: switchMarkup('data-keep-awake-toggle') })}
      ${rowMarkup({
        title: 'Google anahtarı (arama, rota, harita)', stack: true,
        desc: 'İsteğe bağlı. Girersen yer arama, navigasyon rotası (canlı trafik, yeni yollar) ve harita Google Haritalar verisiyle gelir. Google Cloud\'da bu anahtar için şu API\'ler etkin olmalı: Places API (New), Routes API, Map Tiles API. Anahtar yalnızca bu cihazda saklanır.',
        control: '<input type="password" data-google-key-input class="sda-select" placeholder="Google Maps Platform API anahtarı" autocomplete="off" spellcheck="false"><p class="sda-set-row__desc" data-google-key-status></p>',
      })}
      ${rowMarkup({
        title: 'TomTom anahtarı (arama, rota, trafik)', stack: true,
        desc: 'İsteğe bağlı, kart gerektirmez (developer.tomtom.com, günde 2.500 istek ücretsiz). Girersen yer aramaları, trafikli rota (hız limiti, şerit, yol adı) ve canlı trafik katmanı da TomTom ile gelir. Anahtar yalnızca bu cihazda saklanır.',
        control: '<input type="password" data-tomtom-key-input class="sda-select" placeholder="TomTom API anahtarı" autocomplete="off" spellcheck="false"><p class="sda-set-row__desc" data-tomtom-key-status></p>',
      })}
      ${rowMarkup({
        title: 'Haritadaki araç işaretçisi', stack: true,
        control: segMarkup('data-marker-shape', [['arrow', 'Ok'], ['car', 'Araba'], ['dot', 'Nokta']]),
      })}
    `) + `<p class="sda-set-sub">Güncelleme</p>` + groupMarkup(updatePanelMarkup()))}

    ${sectionMarkup('set-data', 'Veri ve Yedekleme', 'backup', `
      ${groupMarkup(`
        ${rowMarkup({
          title: 'Dosyaya yedekle',
          desc: 'Yolculuk, yakıt, bakım, koridor ve ayarlar tek dosyada',
          control: '<button type="button" data-backup-export class="sda-btn sda-btn--secondary sda-btn--sm">Yedekle</button>',
        })}
        ${rowMarkup({
          title: 'Yedekten geri yükle',
          desc: 'Mevcut verilerin üzerine yazar',
          control: '<button type="button" data-backup-import class="sda-btn sda-btn--secondary sda-btn--sm">Geri yükle</button>',
        })}
        <input type="file" data-backup-file-input accept="application/json,.json" hidden>
        <p data-backup-status class="sda-set-note"></p>
      `)}
      <p class="sda-set-sub">Bulut</p>
      <div data-firebase-slot></div>
      <p class="sda-set-sub">Ortalama hız koridorları</p>
      <div class="sda-set-group">
        <details class="sda-set-details">
          <summary>Yeni koridor ekle</summary>
          <form data-corridor-form class="sda-set-form">
            <input name="name" type="text" placeholder="Koridor adı" required class="sda-select">
            <input name="limitKmh" type="number" step="1" placeholder="Hız sınırı (km/h)" required class="sda-select">
            <button type="button" data-set-entry class="sda-btn sda-btn--secondary sda-btn--block">Giriş noktası: mevcut konumu kullan</button>
            <button type="button" data-set-exit class="sda-btn sda-btn--secondary sda-btn--block">Çıkış noktası: mevcut konumu kullan</button>
            <button type="submit" class="sda-btn sda-btn--primary sda-btn--block">Koridoru kaydet</button>
          </form>
        </details>
        <div data-corridor-list></div>
      </div>
    `)}
  `;

  container.querySelectorAll('[data-jump]').forEach((chip) => {
    chip.addEventListener('click', () => {
      container.querySelector(`#${chip.getAttribute('data-jump')}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  bindThemeButtons(container, theme.mode);
  bindThemePackageButtons(container, theme.packageId);
  bindUnitButtons(container, units);
  bindSoundToggle(container, muted);
  renderDeviceSection(container);
  container.querySelector('[data-open-log]')?.addEventListener('click', openDiagnosticsLogModal);
  bindBackgroundServiceToggle(container);
  bindKeepAwakeToggle(container);
  bindOwnerNameInput(container);
  bindBootNotificationToggle(container);
  bindVehicleMarkerShapeSelector(container);
  bindBackupPanel(container);
  bindUpdatePanel(container);
  bindGreetingPanel(container);
  mountGpsDetailCard(container.querySelector('[data-gps-detail]'));
  bindGearPanel(container);
  bindBeepPanel(container);
  const listenToggle = container.querySelector('[data-continuous-toggle]');
  setSwitch(listenToggle, isContinuousListening());
  listenToggle.addEventListener('click', () => {
    void setContinuousListening(!isContinuousListening());
    setSwitch(listenToggle, isContinuousListening());
  });
  bindCorridorForm(container);
  void renderCorridorList(container);
  bindSwitchRows(container);
  bindGoogleKey(container);
  bindTomTomKey(container);
}

/**
 * @param {HTMLElement} container
 * @param {string} activeMode
 */
function bindThemeButtons(container, activeMode) {
  container.querySelectorAll('[data-theme]').forEach((button) => {
    const mode = button.getAttribute('data-theme');
    if (mode === activeMode) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', async () => {
      await setThemeMode(mode);
      container.querySelectorAll('[data-theme]').forEach((b) => b.removeAttribute('aria-current'));
      button.setAttribute('aria-current', 'page');
    });
  });
}

/**
 * @param {HTMLElement} container
 * @param {string} activePackageId
 */
function bindThemePackageButtons(container, activePackageId) {
  container.querySelectorAll('[data-package]').forEach((button) => {
    const id = button.getAttribute('data-package');
    if (id === activePackageId) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', async () => {
      await setThemePackage(id);
      container.querySelectorAll('[data-package]').forEach((b) => b.removeAttribute('aria-current'));
      button.setAttribute('aria-current', 'page');
    });
  });
}

/**
 * @param {HTMLElement} container
 * @param {{distance: string, temperature: string}} units
 */
function bindUnitButtons(container, units) {
  container.querySelectorAll('[data-distance]').forEach((button) => {
    const value = button.getAttribute('data-distance');
    if (value === units.distance) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', async () => {
      await setUnits({ distance: value });
      container.querySelectorAll('[data-distance]').forEach((b) => b.removeAttribute('aria-current'));
      button.setAttribute('aria-current', 'page');
    });
  });

  container.querySelectorAll('[data-temp]').forEach((button) => {
    const value = button.getAttribute('data-temp');
    if (value === units.temperature) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', async () => {
      await setUnits({ temperature: value });
      container.querySelectorAll('[data-temp]').forEach((b) => b.removeAttribute('aria-current'));
      button.setAttribute('aria-current', 'page');
    });
  });
}

/**
 * @param {HTMLElement} container
 * @param {boolean} muted
 */
function bindSoundToggle(container, muted) {
  const button = container.querySelector('[data-sound-toggle]');
  if (!button) return;

  // Anahtar "açık" = sesli asistan açık = sessize alınmamış.
  setSwitch(button, !muted);

  button.addEventListener('click', async () => {
    const nextMuted = !isMuted();
    await setMuted(nextMuted);
    setSwitch(button, !nextMuted);
  });
}

/**
 * @param {HTMLElement} container
 */
function renderDeviceSection(container) {
  const section = container.querySelector('[data-device-section]');
  if (!section) return;

  const state = getBluetoothState();

  if (state.status === 'connected') {
    const ecu = getEcuStatus();
    section.innerHTML = `
      <div class="sda-set-group">
        <div class="sda-set-row">
          <span class="sda-set-row__icon">${iconMarkup('bluetooth', { size: 22 })}</span>
          <div class="sda-set-row__text">
            <p class="sda-set-row__title">${escapeHtml(state.deviceName ?? state.deviceAddress)}</p>
            <p class="sda-set-row__desc">Bağlı OBD adaptörü</p>
          </div>
        </div>
        <div class="sda-set-row">
          <div class="sda-set-row__text"><p class="sda-set-row__title">ELM bağlantısı</p></div>
          <span class="sda-pill" style="color:var(--sda-success);">Bağlandı</span>
        </div>
        <div class="sda-set-row">
          <div class="sda-set-row__text"><p class="sda-set-row__title">ECU bağlantısı</p></div>
          <span class="sda-pill" style="color:${ecuStatusColor(ecu.status)};">${ecuStatusLabel(ecu.status)}</span>
        </div>
        ${ecu.hint ? `<p class="sda-set-note" style="color:var(--sda-warning); padding-top:10px; border-top:1px solid var(--sda-hairline);">${ecu.hint}</p>` : ''}
        <div class="sda-set-row" style="border-top:1px solid var(--sda-hairline);">
          <button type="button" data-disconnect class="sda-btn sda-btn--danger sda-btn--block">Bağlantıyı kes</button>
        </div>
      </div>
    `;
    section.querySelector('[data-disconnect]')?.addEventListener('click', () => disconnectBluetooth());
    return;
  }

  // KRİTİK: Önceki sürüm burada TÜM eşleştirilmiş Bluetooth cihazlarını
  // (kulaklık, hoparlör, diğer telefonlar vb.) listeleyip kullanıcının
  // aralarından OBD adaptörünü kendisinin bulmasını bekliyordu - kalabalık
  // ve kafa karıştırıcıydı. Artık Car Scanner benzeri TEK DÜĞME: kullanıcı
  // hiçbir cihaz listesi görmez, "Bağlan" dokunuşu bluetooth-manager.js'teki
  // scanAndConnectElm() ile eşleştirilmiş cihazlar arasından ELM327/OBD2
  // adaptörünü kendisi bulup doğrudan bağlanır.
  if (!section.querySelector('[data-connect-elm]')) {
    section.innerHTML = `
      <div class="sda-set-group">
        <div class="sda-set-row">
          <span class="sda-set-row__icon">${iconMarkup('bluetooth', { size: 22 })}</span>
          <div class="sda-set-row__text">
            <p class="sda-set-row__title">Adaptör bağlı değil</p>
            <p data-connect-status class="sda-set-row__desc">Eşleştirilmiş ELM327/OBD2 adaptörü otomatik bulunur</p>
          </div>
        </div>
        <div class="sda-set-row" style="border-top:1px solid var(--sda-hairline);">
          <button type="button" data-connect-elm class="sda-btn sda-btn--primary sda-btn--block">${iconMarkup('bluetooth', { size: 20 })} Bağlan</button>
        </div>
      </div>
    `;
    bindConnectElmButton(section);
  }

  updateConnectStatusLine(section, state);
}

/**
 * @param {import('../obd/ecu-connection-store.js').EcuStatus} status
 * @returns {string}
 */
function ecuStatusLabel(status) {
  const labels = { idle: 'Beklemede', handshaking: 'Bağlanıyor', connected: 'Bağlandı', failed: 'Yanıt Yok' };
  return labels[status] ?? status;
}

/**
 * @param {import('../obd/ecu-connection-store.js').EcuStatus} status
 * @returns {string}
 */
function ecuStatusColor(status) {
  if (status === 'connected') return 'var(--sda-success)';
  if (status === 'failed') return 'var(--sda-danger)';
  return 'var(--sda-warning)'; // idle/handshaking
}

/**
 * "Bağlan" düğmesini bağlar - eşleştirilmiş cihaz listesini hiç göstermeden
 * doğrudan ELM327/OBD2 adaptörünü bulup bağlanmayı dener.
 * @param {HTMLElement} section
 */
function bindConnectElmButton(section) {
  const button = section.querySelector('[data-connect-elm]');
  const statusEl = section.querySelector('[data-connect-status]');

  button?.addEventListener('click', async () => {
    button.disabled = true;
    if (statusEl) statusEl.textContent = 'ELM327/OBD2 adaptörü aranıyor...';

    const result = await scanAndConnectElm();

    button.disabled = false;
    if (!result.ok && statusEl) {
      statusEl.textContent = result.reason === 'not_found'
        ? 'Eşleştirilmiş cihazlar arasında bir OBD adaptörü bulunamadı. Önce Android Bluetooth ayarlarından ELM327 adaptörünü eşleştirin.'
        : 'Bağlantı kurulamadı. Adaptörün açık ve menzilde olduğundan emin olup tekrar deneyin.';
    }
  });
}

/**
 * connecting/reconnecting durumlarını KALICI durum satırına yazar - listeyi
 * yeniden çizmez, yalnızca metni günceller.
 * @param {HTMLElement} section
 * @param {import('../bluetooth/bluetooth-manager.js').BluetoothState} state
 */
function updateConnectStatusLine(section, state) {
  const statusEl = section.querySelector('[data-connect-status]');
  if (!statusEl) return;

  if (state.status === 'connecting') {
    statusEl.textContent = `${state.deviceName ?? state.deviceAddress ?? 'Cihaz'} cihazına bağlanılıyor...`;
  } else if (state.status === 'reconnecting') {
    statusEl.textContent = 'Yeniden bağlanılıyor...';
  }
  // "disconnected" durumunda burada BİLİNÇLİ OLARAK hiçbir şey yazılmıyor -
  // tıklama işleyicisinin yazdığı "bağlantı kurulamadı" mesajının üzerine
  // yazıp silmemek için. Mesaj yalnızca kullanıcı tekrar bir cihaza
  // dokunduğunda ("bağlanılıyor..." ile) değişir.
}

/**
 * @param {HTMLElement} container
 */
function bindCorridorForm(container) {
  const form = container.querySelector('[data-corridor-form]');
  if (!form) return;

  let entryPoint = null;
  let exitPoint = null;

  form.querySelector('[data-set-entry]')?.addEventListener('click', () => {
    const pos = getLastPosition();
    if (!pos) { window.alert('Konum henüz alınamadı.'); return; }
    entryPoint = { lat: pos.latitude, lon: pos.longitude };
    form.querySelector('[data-set-entry]').textContent = 'Giriş noktası: ayarlandı ✓';
  });

  form.querySelector('[data-set-exit]')?.addEventListener('click', () => {
    const pos = getLastPosition();
    if (!pos) { window.alert('Konum henüz alınamadı.'); return; }
    exitPoint = { lat: pos.latitude, lon: pos.longitude };
    form.querySelector('[data-set-exit]').textContent = 'Çıkış noktası: ayarlandı ✓';
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!entryPoint || !exitPoint) {
      window.alert('Önce giriş ve çıkış noktalarını ayarlayın.');
      return;
    }

    const data = new FormData(form);
    await createCorridor({
      name: data.get('name'),
      entry_lat: entryPoint.lat,
      entry_lon: entryPoint.lon,
      exit_lat: exitPoint.lat,
      exit_lon: exitPoint.lon,
      limit_kmh: parseFloat(data.get('limitKmh')),
    });
    await refreshCorridors();

    form.reset();
    entryPoint = null;
    exitPoint = null;
    form.querySelector('[data-set-entry]').textContent = 'Giriş noktası: mevcut konumu kullan';
    form.querySelector('[data-set-exit]').textContent = 'Çıkış noktası: mevcut konumu kullan';
    await renderCorridorList(container);
  });
}

/**
 * @param {HTMLElement} container
 */
async function renderCorridorList(container) {
  const listEl = container.querySelector('[data-corridor-list]');
  if (!listEl) return;

  const corridors = await listCorridors();
  if (corridors.length === 0) {
    listEl.innerHTML = '<p class="sda-set-note" style="padding-top:10px; border-top:1px solid var(--sda-hairline);">Henüz koridor tanımlanmadı.</p>';
    return;
  }

  listEl.innerHTML = corridors.map((c) => `
    <div class="sda-set-row" style="border-top:1px solid var(--sda-hairline);">
      <div class="sda-set-row__text">
        <p class="sda-set-row__title">${escapeHtml(c.name)}</p>
        <p class="sda-set-row__desc">Sınır: ${c.limit_kmh} km/h</p>
      </div>
      <button type="button" data-delete-corridor="${c.id}" class="sda-btn sda-btn--danger sda-btn--sm">Sil</button>
    </div>
  `).join('');

  listEl.querySelectorAll('[data-delete-corridor]').forEach((button) => {
    button.addEventListener('click', async () => {
      await deleteCorridor(Number(button.getAttribute('data-delete-corridor')));
      await refreshCorridors();
      await renderCorridorList(container);
    });
  });
}
