import { initThemeManager } from './theme-manager.js';
import { initOutsideTemp } from './outside-temp.js';
import { initKeepAwake } from './keep-awake.js';
import { initOwnerName, getOwnerName } from './owner-name-store.js';
import { initGreetingPreferences } from './greeting-preferences-store.js';
import { initVehicleMarkerPreference } from './vehicle-marker-preference.js';
import { initBackButtonHandler } from './back-button.js';
import { requestAllPermissionsUpfront } from './permissions-bootstrap.js';
import { initViewRouter } from './view-router.js';
import { mountNavIcons } from './nav-icons.js';
import { initUnitsStore } from './units-store.js';
import { initTts } from '../voice/tts.js';
import { initDashboardConfigStore } from './dashboard-config-store.js';
import { logError, logInfo, logWarn } from './logger.js';
import { escapeHtml } from './html.js';
import { initBluetoothManager, tryAutoConnect, getState as getBluetoothState, onStateChange as onBluetoothStateChange } from '../bluetooth/bluetooth-manager.js';
import { attachElm327Transport, detachElm327Transport, runInitSequence, discoverSupportedPids, readVin, readFuelType, readProtocolNumber, resetAdapterCapabilities } from '../obd/elm327.js';
import { setEcuStatus, getEcuStatus, onEcuStatusChange, onEcuRetryRequested } from '../obd/ecu-connection-store.js';
import { setVehicleInfo, getVehicleInfo } from './vehicle-info-store.js';
import { initDashboardView } from '../ui/dashboard-view.js';
import { readGreetingValues, speakConnectionGreeting } from '../voice/greeting.js';
import { speak } from '../voice/tts.js';
import { initVoiceAlerts } from '../voice/voice-alerts.js';
import { initVoiceCommands } from '../voice/voice-commands.js';
import { initStt, startListeningMode, stopListeningMode } from '../voice/stt.js';
import { initVoiceButtons } from '../ui/voice-button.js';
import { initDatabase } from '../data/database.js';
import { initTripRecorder } from '../trip/trip-recorder.js';
import { initTripView } from '../ui/trip-view.js';
import { initGpsTracker } from './gps-tracker.js';
import { initSpeedCameraService } from '../maps/speed-camera-service.js';
import { initFavoritesStore } from '../maps/favorites-store.js';
import { initAverageSpeedCorridor } from '../maps/average-speed-corridor.js';
import { initFuelView } from '../ui/fuel-view.js';
import { checkMaintenanceDue, syncReminders } from '../maintenance/maintenance-reminder.js';
import { initDiagnosticsView } from '../ui/diagnostics-view.js';
import { initAiView } from '../ui/ai-view.js';
import { initSettingsView } from '../ui/settings-view.js';
import { startUpdateAutoCheck } from '../ui/settings-update-panel.js';
import { initFavoriteBrandsStore } from './favorite-brands-store.js';
import { initBeeper } from './beeper.js';
import { initEngineSize } from '../fuel/instant-consumption.js';
import { checkForNewDtcs } from '../diagnostics/dtc-watch.js';
import { initGearAdvisor } from './gear-advisor.js';
import { initStationBrandStore } from '../maps/station-brand-store.js';
import { initFuelStationCache } from '../maps/fuel-station-cache.js';
import { initBackgroundService, notifyVehicleConnected } from './background-service.js';

let elm327InitializedForThisConnection = false;
let isVehicleConnectionVerified = false;

/** Her Bluetooth bağlanma/kopmada artar: eski bağlantının yarım kalan başlatma döngüsü yenisine karışmasın. */
let connectionGeneration = 0;

/**
 * Araç oturumu: aynı adaptöre kısa kopmalardan sonra yeniden bağlanmak AYNI sürüştür - karşılama, bakım
 * hatırlatması ve "araç bağlandı" bildirimi tekrarlanmaz, araç bilgisi yeniden okunmaz.
 */
const SESSION_GAP_MS = 10 * 60 * 1000;
/** Bağlantı bu süre içinde geri gelirse "Araç bağlantısı kesildi" denmez (sürüşteki kısa kopmalar). */
const DISCONNECT_ANNOUNCE_DELAY_MS = 20000;
const session = { deviceAddress: null, greeted: false, lastVerifiedAt: 0 };
let disconnectAnnounceTimer = null;
let maintenanceChecked = false;

const protocolKey = (address) => `sda.obd.protocol.${address ?? 'x'}`;
function getStoredProtocol(address) {
  try { return localStorage.getItem(protocolKey(address)); } catch { return null; }
}
function storeProtocol(address, protocol) {
  try { if (protocol) localStorage.setItem(protocolKey(address), protocol); } catch { /* önemsiz */ }
}

window.addEventListener('error', (event) => {
  logError('app-init', 'Yakalanmamış hata', event.error ?? event.message);
  showNonFatalErrorBanner(event.error ?? event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  logError('app-init', 'Yakalanmamış promise reddi', event.reason);
  showNonFatalErrorBanner(event.reason);
});

/** Açılışın tek adımı: hata verirse günlüğe yazılır, uygulamanın kalanı açılmaya devam eder. */
async function step(name, run) {
  try {
    await run();
  } catch (error) {
    logError('app-init', `Açılış adımı başarısız: ${name}`, error);
  }
}

async function bootstrap() {
  try {
    await step('tema', initThemeManager);
    await step('geri tuşu', initBackButtonHandler);
    void initKeepAwake();
    await step('isim', initOwnerName);
    await step('karşılama tercihleri', initGreetingPreferences);
    await step('araç işaretçisi', initVehicleMarkerPreference);
    void requestAllPermissionsUpfront();
    initViewRouter('dashboard');
    mountNavIcons();
    await step('birimler', initUnitsStore);
    await step('ses', initTts);
    await step('sesli komut', async () => { await initStt(); initVoiceCommands(); initVoiceButtons(); });
    await step('panel düzeni', initDashboardConfigStore);
    await step('bip', initBeeper);
    await step('motor hacmi', initEngineSize);
    await step('vites', initGearAdvisor);
    await step('favori markalar', initFavoriteBrandsStore);
    await step('istasyon düzenlemeleri', initStationBrandStore);
    await step('veritabanı', initDatabase);
    await step('favori konumlar', initFavoritesStore);
    await step('bluetooth', initBluetoothManager);
    await step('konum', initGpsTracker);
    await step('istasyon önbelleği', initFuelStationCache);
    bindConnectionStatusDot();
    bindConnectionStatusToast();
    await step('dış sıcaklık', initOutsideTemp);
    await step('panel', initDashboardView);
    await step('yolculuk kaydı', initTripRecorder);
    void step('hatırlatmalar', syncReminders);
    await step('yolculuk ekranı', initTripView);
    // Harita kitaplığı büyüktür: Panel'i bekletmeden arka planda yüklenir (hız sınırı uyarısı da oradan çalışır).
    void step('harita', async () => (await import('../ui/navigation-drive-view.js')).initNavigationDriveView());
    await step('yakıt ve bakım', initFuelView);
    await step('arıza merkezi', initDiagnosticsView);
    await step('analiz', initAiView);
    await step('ayarlar', initSettingsView);
    startUpdateAutoCheck();
    await step('radar', initSpeedCameraService);
    await step('koridorlar', initAverageSpeedCorridor);
    // Bakım hatırlatması da bir sesli karşılamadır: ECU doğrulanınca okunur (bkz. completeVerifiedConnection).
    void initBackgroundService();

    // Bulut internet bekler: araca bağlanmayı geciktirmesin diye beklenmez.
    void step('bulut', async () => {
      const [{ initFirebaseService }, { initFirebaseSettingsPanel }] = await Promise.all([
        import('../cloud/firebase-service.js'), import('../ui/settings-firebase-panel.js'),
      ]);
      const result = await initFirebaseService();
      initFirebaseSettingsPanel();
      logInfo('app-init', result.enabled ? 'Firebase anonim oturum hazır' : 'Firebase kullanılamıyor; yerel çalışma devam ediyor.');
    });

    onBluetoothStateChange((state) => {
      if (state.status === 'connected' && !elm327InitializedForThisConnection) {
        elm327InitializedForThisConnection = true;
        connectionGeneration += 1;
        void initializeElm327AndVoice(connectionGeneration, state.deviceAddress, state.deviceName);
      } else if (state.status !== 'connected') {
        if (elm327InitializedForThisConnection) connectionGeneration += 1;
        elm327InitializedForThisConnection = false;
        if (getEcuStatus().status !== 'idle') setEcuStatus('idle');
        if (isVehicleConnectionVerified) {
          isVehicleConnectionVerified = false;
          stopListeningMode();
          session.lastVerifiedAt = Date.now();
          clearTimeout(disconnectAnnounceTimer);
          disconnectAnnounceTimer = setTimeout(() => {
            if (!isVehicleConnectionVerified) void speak('Araç bağlantısı kesildi.');
          }, DISCONNECT_ANNOUNCE_DELAY_MS);
        }
      }
    });

    onEcuRetryRequested(() => {
      const bt = getBluetoothState();
      if (bt.status !== 'connected' || getEcuStatus().status === 'handshaking') return;
      elm327InitializedForThisConnection = true;
      connectionGeneration += 1;
      void initializeElm327AndVoice(connectionGeneration, bt.deviceAddress, bt.deviceName);
    });

    bindEcuRecovery();
    void tryAutoConnect();
    logInfo('app-init', 'Smart Drive AI başlatıldı');
  } catch (error) {
    logError('app-init', 'Uygulama başlatılırken kritik hata oluştu', error);
    renderFatalError(error);
  }
}

/**
 * ELM327'yi başlatır, ECU'yu GERÇEK veriyle doğrular; doğrulanınca göstergeler hemen akar, sesli karşılama
 * ARDINDAN (beklenmeden) okunur. ECU doğrulanmadıkça sesli asistan hiçbir şey söylemez.
 * @param {number} generation - Bu bağlantının numarası; bağlantı yenilenirse eski döngü kendiliğinden biter.
 * @param {string|null} deviceAddress
 * @param {string|null} deviceName
 */
async function initializeElm327AndVoice(generation, deviceAddress, deviceName) {
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 3000;
  const stale = () => generation !== connectionGeneration || getBluetoothState().status !== 'connected';
  const resume = session.greeted && session.deviceAddress === deviceAddress && Date.now() - session.lastVerifiedAt < SESSION_GAP_MS;
  if (session.deviceAddress !== deviceAddress) resetAdapterCapabilities();
  setEcuStatus('handshaking');

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      attachElm327Transport();
      await runInitSequence({ protocol: getStoredProtocol(deviceAddress) });
      if (stale()) return;
      const supportedPids = await discoverSupportedPids();
      if (stale()) return;
      if (supportedPids.length) setVehicleInfo({ supportedPids });
      const values = await readGreetingValues();
      if (stale()) return;
      if (!values) {
        if (attempt < MAX_ATTEMPTS) { await sleep(RETRY_DELAY_MS); if (stale()) return; continue; }
        setEcuStatus('failed', 'Kontak açık mı, motor çalışıyor mu kontrol edin');
        return;
      }
      logInfo('app-init', `ECU doğrulandı (deneme ${attempt}/${MAX_ATTEMPTS}${resume ? ', kısa kopma sonrası devam' : ''})`, { supportedPidCount: supportedPids.length });
      completeVerifiedConnection(deviceAddress);
      void finishVehicleSession({ generation, deviceAddress, deviceName, values, resume });
      return;
    } catch (error) {
      if (stale()) return;
      logError('app-init', `ELM327 başlatma sırasında hata (deneme ${attempt}/${MAX_ATTEMPTS})`, error);
      detachElm327Transport();
      stopListeningMode();
      if (attempt >= MAX_ATTEMPTS) {
        elm327InitializedForThisConnection = false;
        setEcuStatus('failed', 'Bağlantı hatası - tekrar deneyin');
        return;
      }
      await sleep(RETRY_DELAY_MS);
      if (stale()) return;
    }
  }
}

/**
 * ECU doğrulandıktan SONRA: protokolü sonraki bağlantı için saklar, araç bilgisini (gerekirse) okur ve oturumun
 * ilk doğrulamasıysa karşılamayı, "araç bağlandı" bildirimini ve bakım hatırlatmasını yapar.
 */
async function finishVehicleSession({ generation, deviceAddress, deviceName, values, resume }) {
  const alive = () => generation === connectionGeneration && isVehicleConnectionVerified;
  if (!resume) {
    session.greeted = true;
    void speakConnectionGreeting(getOwnerName(), values);
    void notifyVehicleConnected(deviceName ?? deviceAddress);
    if (!maintenanceChecked) {
      maintenanceChecked = true;
      void checkMaintenanceDue().catch((error) => logWarn('app-init', 'Bakım kontrolü yapılamadı', error));
    }
  }
  try {
    const protocol = await readProtocolNumber();
    if (alive()) storeProtocol(deviceAddress, protocol);
    const known = getVehicleInfo();
    if (resume && known.fuelType) return;
    const vin = alive() ? await readVin() : null;
    const fuelType = alive() ? await readFuelType() : null;
    if (alive()) {
      setVehicleInfo({ vin, fuelType });
      logInfo('app-init', 'Araç bilgileri alındı', { vin, fuelType });
    }
    if (!resume && alive()) await checkForNewDtcs();
  } catch (error) {
    logWarn('app-init', 'Araç bilgisi okunamadı (önemsiz)', error);
  }
}

/** Araç doğrulandıktan sonra sesli uyarı/komut/dinleme akışını başlatır. */
function completeVerifiedConnection(deviceAddress) {
  isVehicleConnectionVerified = true;
  clearTimeout(disconnectAnnounceTimer);
  session.deviceAddress = deviceAddress ?? session.deviceAddress;
  session.lastVerifiedAt = Date.now();
  setEcuStatus('connected');
  initVoiceAlerts();
  startListeningMode();
}

/**
 * Başlangıçta araç yanıt vermediyse (kontak geç açıldı vb.) ama sonradan canlı veri gelmeye
 * başlayıp ECU durumu "bağlandı"ya dönerse, atlanmış olan araç bilgisi + ses akışını tamamlar.
 */
function bindEcuRecovery() {
  onEcuStatusChange((ecu) => {
    if (ecu.status !== 'connected' || isVehicleConnectionVerified || getBluetoothState().status !== 'connected') return;
    const generation = connectionGeneration;
    const { deviceAddress, deviceName } = getBluetoothState();
    void (async () => {
      try {
        const supportedPids = await discoverSupportedPids();
        if (supportedPids.length) setVehicleInfo({ supportedPids });
      } catch (error) {
        logWarn('app-init', 'ECU toparlandıktan sonra PID listesi okunamadı', error);
      }
      if (generation !== connectionGeneration || isVehicleConnectionVerified || getBluetoothState().status !== 'connected') return;
      const values = await readGreetingValues();
      if (!values || generation !== connectionGeneration || isVehicleConnectionVerified) return;
      const resume = session.greeted && session.deviceAddress === deviceAddress && Date.now() - session.lastVerifiedAt < SESSION_GAP_MS;
      completeVerifiedConnection(deviceAddress);
      void finishVehicleSession({ generation, deviceAddress, deviceName, values, resume });
    })();
  });
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function bindConnectionStatusDot() {
  const dot = document.querySelector('.sda-status-dot');
  if (!dot) { logWarn('app-init', 'Durum noktası elemanı bulunamadı'); return; }
  const update = () => {
    const bt = getBluetoothState();
    const ecu = getEcuStatus();
    let domState = 'disconnected';
    if (bt.status === 'connected' && ecu.status === 'connected' && bt.quality !== 'weak') domState = 'connected';
    else if (bt.status === 'connected' || bt.status === 'reconnecting') domState = 'error';
    dot.setAttribute('data-state', domState);
  };
  onBluetoothStateChange(update);
  onEcuStatusChange(update);
  update();
}

function bindConnectionStatusToast() {
  let lastStatus = null;
  onBluetoothStateChange((state) => {
    if (state.status === lastStatus) return; // yalnızca sinyal kalitesi değişti: aynı bildirim tekrarlanmasın
    lastStatus = state.status;
    const existing = document.querySelector('[data-connection-toast]');
    if (existing) existing.remove();
    if (state.status === 'disconnected') return;
    const toast = document.createElement('div');
    toast.setAttribute('data-connection-toast', '');
    toast.setAttribute('role', 'status');
    const isConnected = state.status === 'connected';
    toast.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top, 0px) + 6px);left:50%;transform:translateX(-50%);max-width:80vw;z-index:9998;pointer-events:none;border-radius:999px;' + `background:${isConnected ? 'var(--sda-success, #34D399)' : 'var(--sda-accent, #FF8A3D)'};` + 'color:#14171C;padding:4px 14px;font-size:.72rem;text-align:center;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 14px rgba(0,0,0,.35);';
    toast.textContent = isConnected ? `Bağlandı: ${state.deviceName ?? state.deviceAddress}` : state.status === 'reconnecting' ? 'Araç bağlantısı yeniden kuruluyor...' : `${state.deviceName ?? state.deviceAddress ?? 'Araç'} cihazına bağlanılıyor...`;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), isConnected ? 3000 : 5000);
  });
}

function showNonFatalErrorBanner(error) {
  const details = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? 'Bilinmeyen hata');
  const existing = document.querySelector('[data-error-banner]');
  if (existing) existing.remove();
  const banner = document.createElement('div');
  banner.setAttribute('data-error-banner', '');
  banner.setAttribute('role', 'alert');
  banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:var(--sda-danger,#FF5A5F);color:#14171C;padding:10px 12px;font-size:.8rem;white-space:pre-wrap;word-break:break-word;';
  banner.textContent = `Hata: ${details}`;
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.style.cssText = 'float:right;background:none;border:none;font-size:1rem;padding:0 4px;';
  closeBtn.addEventListener('click', () => banner.remove());
  banner.prepend(closeBtn);
  document.body.appendChild(banner);
}

function renderFatalError(error) {
  const root = document.getElementById('app-root');
  if (!root) return;
  const details = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error ?? 'Bilinmeyen hata');
  root.innerHTML = `<div class="sda-empty-state" role="alert"><p class="sda-empty-state__title">Uygulama başlatılamadı</p><p>Lütfen uygulamayı yeniden başlatın. Aşağıdaki teknik detayı geliştiriciyle paylaşabilirsiniz.</p><pre style="white-space:pre-wrap;text-align:left;font-size:.75rem;color:var(--sda-danger);background:var(--sda-bg-elevated);padding:12px;border-radius:8px;margin-top:12px;overflow-x:auto;">${escapeHtml(details)}</pre></div>`;
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap);
else bootstrap();
