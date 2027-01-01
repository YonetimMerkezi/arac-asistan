/**
 * navigation-drive-view.js
 * ---------------------------------------------------------------------------
 * Smart Drive AI - sürüş navigasyonu (MapLibre GL).
 *
 * Neden MapLibre: vektör harita GPU'da çizilir; dönüş (bearing), eğim (pitch) ve yakınlaşma
 * yerel olarak ve akıcı çalışır. Eski Leaflet çözümü haritayı CSS ile döndürüyordu: karolar
 * eksik kalıyor, yazılar ters duruyor ve yakınlaşma takılıyordu.
 *
 * Özellikler:
 *  - Araç yönü her zaman yukarı (heading-up), araç ekranın alt üçte birinde.
 *  - Hıza göre otomatik yakınlaşma/uzaklaşma, dönüşe yaklaşırken ek yakınlaşma.
 *  - Rota üstünde hız limiti tabelaları + ekranda büyük limit tabelası (≈ = tahmini).
 *  - Sesli yönlendirme (uzak/yakın/şimdi), limit aşımı ve rota dışı uyarısı.
 *  - Google Haritalar'a geçiş düğmesi.
 * ---------------------------------------------------------------------------
 */

import { getState as getBluetoothState } from '../bluetooth/bluetooth-manager.js';
import maplibregl from 'maplibre-gl';
import { micButtonMarkup } from './voice-button.js';
import { holdScreenAwake } from '../core/keep-awake.js';
import { searchAddress } from '../maps/forward-geocode.js';
import { Browser } from '@capacitor/browser';
import { hasGooglePlaces, googlePlaceLocation } from '../maps/google-places.js';
import { getTomTomKey, hasTomTom } from '../maps/tomtom-places.js';
import {
  getCachedGoogleTileSession, ensureGoogleTileSession, googleTileUrlTemplate, isGoogleTileUrl, noteGoogleTileRequest,
  GOOGLE_TILES_ATTRIBUTION, MAP_BASES, MAP_BASE_PREF_KEY, MAP_BASE_LABELS, isMapBaseAvailable, getPreferredMapBase, nextMapBase,
} from '../maps/google-map-tiles.js';
import { findNearbyPlaces, findNearbyPoi } from '../maps/poi-search.js';
import { reverseGeocodeIlIlce } from '../maps/reverse-geocode.js';
import { resolveStationBrand, openStationModal, effectiveStationPrice, stationBrandOptions } from './navigation-fuel-panel.js';
import { brandMarkerMarkup, brandBadgeMarkup } from './components/brand-badge.js';
import { getDrivingRoute } from '../maps/route-service.js';
import { loadRouteTraffic, sliceRoute, TRAFFIC_COLORS } from '../maps/route-traffic.js';
import { getVehicleMarker, onVehicleMarkerChange } from '../core/vehicle-marker-preference.js';
import { drawVehicle } from '../maps/vehicle-3d.js';
import { setNavFullscreen, onNavFullscreenChange } from '../core/nav-fullscreen-state.js';
import { OFFLINE_PROTOCOL } from '../maps/osm-tiles.js';
import { applyNightColors, forgetDayColors, isNightAt } from '../maps/night-style.js';
import { OFFLINE_STYLE_URL, RASTER_STYLE, STYLE_URL, loadOffline } from '../maps/offline-vector-map.js';
import { isDownloadedAt, listRegions } from '../maps/offline-region-store.js';
import { openOfflineRegionPanel } from './offline-region-panel.js';
import { onPosition, getLastPosition, getStoredPosition, ensureGpsTracking } from '../core/gps-tracker.js';
import { preloadLimitsAround, findLimitAt, limitsAlongRoute, defaultLimitForRoadClass } from '../maps/speed-limit-service.js';
import { preloadRoads } from '../maps/road-class.js';
import { updateSpeedWarning, OVER_TOLERANCE_KMH } from '../maps/speed-warning.js';
import { getCachedCameras, onCamerasUpdate } from '../maps/speed-camera-service.js';
import { getOutsideTemp, formatOutsideTemp } from '../core/outside-temp.js';
import { onGearChange, getGearState, isGearFeatureOn } from '../core/gear-advisor.js';
import { getLivePidValue, onLiveDataChange } from '../core/vehicle-live-data-store.js';
import { getLatestLitersPerHour, estimateLitersPer100Km } from '../fuel/instant-consumption.js';
import { onViewChange, getActiveView, navigateTo } from '../core/view-router.js';
import { initNavigationPip, setNavigationActive, setNavigationText } from '../core/navigation-pip.js';
import { openGoogleMapsNavigation } from '../core/app-launcher.js';
import { getFavoriteLocation, setFavoriteLocation, listFavoriteLocations, removeFavoriteLocation, onFavoritesChange } from '../maps/favorites-store.js';
import { getFuelStationCache, onFuelStationCacheUpdate, forceRefreshFuelStationCache } from '../maps/fuel-station-cache.js';
import { assignBrand, addStation, removeStation, restoreStation, getRemovedStationNear, getEditedStationPoints, onStationEditsChange, applyStationEdits } from '../maps/station-brand-store.js';
import { matchStationByName, getFuelPrices } from '../maps/fuel-price-service.js';
import { speak, clearSpeechQueue } from '../voice/tts.js';
import { logInfo, logWarn } from '../core/logger.js';

/* ------------------------------------------------------------------ sabitler */

/** TomTom vektör stili (anahtar varsa). */
const tomtomStyleUrl = () => `https://api.tomtom.com/style/1/style/22.2.1-9?key=${getTomTomKey()}&map=2/basic_street-light&poi=2/poi_light`;
/**
 * Google 2D yol haritası (Map Tiles API): yeni açılan yollar en erken burada görünür. Karolar yüksek
 * çözünürlüklü (2x) istenir, 256 px'e sığdırılır: yazılar keskin kalır.
 */
const googleRasterStyle = (session) => ({
  version: 8,
  sources: { gmap: { type: 'raster', tiles: [googleTileUrlTemplate(session)], tileSize: 256, maxzoom: 22, attribution: GOOGLE_TILES_ATTRIBUTION } },
  layers: [{ id: 'gmap', type: 'raster', source: 'gmap' }],
});
/** Bir harita kaynağının stili. Google oturumu henüz yoksa null (oturum açılınca geçilir). */
function styleForBase(base) {
  if (base === 'google') { const session = getCachedGoogleTileSession(); return session ? googleRasterStyle(session) : null; }
  if (base === 'tomtom') return tomtomStyleUrl();
  return STYLE_URL;
}
/** TomTom vektör stili açılamazsa önce TomTom karo haritası denenir (güncel yollar korunur), o da olmazsa OSM. */
const tomtomRasterStyle = () => ({
  version: 8,
  sources: { tt: { type: 'raster', tiles: [`https://api.tomtom.com/map/1/tile/basic/main/{z}/{x}/{y}.png?key=${getTomTomKey()}&tileSize=256`], tileSize: 256, maxzoom: 22, attribution: '© TomTom, © OpenStreetMap' } },
  layers: [{ id: 'tt', type: 'raster', source: 'tt' }],
});
const STYLE_TIMEOUT_MS = 9000;
const OFF_ROUTE_METERS = 45;
const OFF_ROUTE_HITS = 2;
const REROUTE_COOLDOWN_MS = 3000;
/** Araç rotaya bu kadar (m) yakınsa harita konumu rotaya yapıştırılır (Google tarzı). */
const SNAP_METERS = 30;
const ARRIVAL_METERS = 30;
const SIGN_AHEAD_POINTS = 260;
/** Limit bulunamazsa son bilinen limit ekranda en çok bu kadar (ms) kalır. */
const LIMIT_HOLD_MS = 5000;

/* ------------------------------------------------------------------ durum */

const S = {
  map: null,
  styleFailedOver: false,
  baseMap: 'osm',
  ready: false,
  carMarker: null,
  carEl: null,
  carPos: null,
  animFrame: 0,
  snap: null,
  fix: null,
  viewHeading: 0,
  engineRaf: 0,
  engineLast: 0,
  camLast: null,
  carVel: [0, 0],
  satHidden: new Set(),
  offlineMap: false,
  offset: [0, 0],
  camZoom: null,
  camPitch: null,
  routeDrawnAt: 0,
  routeDrawnProgress: -1,
  trafficOn: (() => { try { return localStorage.getItem('sda.nav.traffic') === '1'; } catch { return false; } })(),
  nightMode: (() => { try { return localStorage.getItem('sda.nav.night') || 'auto'; } catch { return 'auto'; } })(),
  satellite: (() => { try { return localStorage.getItem('sda.nav.sat') === '1'; } catch { return false; } })(),
  alts: [],
  altIdx: 0,
  follow: true,
  navActive: false,
  fullscreen: false,
  voice: true,
  lastPos: null,
  heading: 0,
  headingKnown: false,
  prevFix: null,
  dest: null,
  route: null,
  coords: [],
  cum: [],
  total: 0,
  progress: 0,
  steps: [],
  stepIndex: 0,
  stepAnn: { far: false, near: false },
  minStepDist: Infinity,
  offHits: 0,
  rerouteBusy: false,
  lastRerouteAt: 0,
  limit: null,
  limitAt: 0,
  lastLimitCheck: 0,
  signMarkers: new Map(),
  signAt: 0,
  cameraMarkers: [],
  pendingFavorite: null,
  stops: [],
  searchTimer: null,
  searchSeq: 0,
  posOff: null,
  liveOff: null,
  viewOff: null,
  camOff: null,
  resizeObs: null,
};

const el = (id) => document.getElementById(id);
const setText = (id, value) => { const n = el(id); if (n) n.textContent = value ?? ''; };
const show = (id, display) => { const n = el(id); if (n) n.style.display = display; };
const msg = (text) => setText('ndv-msg', text);

/** Tam ekran navigasyonda da görünen kısa uyarı şeridi (msg tam ekranda gizli kalıyordu). */
function banner(text, ms = 4000) {
  msg(text);
  const node = el('ndv-banner');
  if (!node) return;
  clearTimeout(S.bannerTimer);
  node.textContent = text;
  node.style.display = 'block';
  if (ms) S.bannerTimer = setTimeout(() => { node.style.display = 'none'; }, ms);
}
const hideBanner = () => { clearTimeout(S.bannerTimer); const n = el('ndv-banner'); if (n) n.style.display = 'none'; };

/* ------------------------------------------------------------------ yardımcılar */

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLon = (lon2 - lon1) * rad;
  const y = Math.sin(dLon) * Math.cos(lat2 * rad);
  const x = Math.cos(lat1 * rad) * Math.sin(lat2 * rad) - Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos(dLon);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

const shortestDelta = (from, to) => ((to - from + 540) % 360) - 180;

function formatMeters(m) {
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  return `${Math.max(10, Math.round(m / 10) * 10)} m`;
}

/** Kalan süre: "25 dk", "1 sa 5 dk". */
function formatRemaining(minutes) {
  const total = Math.max(1, Math.round(minutes));
  const hours = Math.floor(total / 60);
  return hours ? `${hours} sa ${total % 60} dk` : `${total} dk`;
}

function formatEta(minutes) {
  const eta = new Date(Date.now() + minutes * 60000);
  return `${String(eta.getHours()).padStart(2, '0')}:${String(eta.getMinutes()).padStart(2, '0')}`;
}

function arrowFor(instruction) {
  const t = String(instruction ?? '').toLowerCase();
  if (t.includes('hedefe') || t.includes('ulaştınız')) return '⚑';
  if (t.includes('u dönüşü')) return '↶';
  if (t.includes('kavşak')) return '⟳';
  if (t.includes('hafif sola')) return '↖';
  if (t.includes('hafif sağa')) return '↗';
  if (t.includes('keskin sola') || t.includes('sola')) return '↰';
  if (t.includes('keskin sağa') || t.includes('sağa')) return '↱';
  return '↑';
}

const lowerFirst = (s) => (s ? s.charAt(0).toLocaleLowerCase('tr-TR') + s.slice(1) : s);

/* ------------------------------------------------------------------ sesli yönlendirme */

/** Sesli mesaj: eskisini kesip en güncelini söyler; hatalar günlüğe yazılır (sessizce yutulmaz). */
function say(text, { interrupt = true } = {}) {
  if (!S.voice || !text) return;
  if (interrupt) clearSpeechQueue();
  speak(text).catch((error) => logWarn('navigation', 'Sesli uyarı çalınamadı', error));
}

/* ------------------------------------------------------------------ yerleşim */

function ensureLayout() {
  const view = document.querySelector('[data-view="navigation-drive"]');
  if (!view) return null;
  if (view.querySelector('#ndv-root')) return view;
  view.innerHTML = `
  <div id="ndv-root">
    <div id="ndv-search-row">
      <div id="ndv-search-box"><span>⌕</span><input id="ndv-input" type="search" placeholder="Nereye gidiyorsun?" autocomplete="off"><button id="ndv-clear-search" type="button" aria-label="Temizle">×</button></div>
      <button id="ndv-search-btn" class="ndv-btn" type="button">Ara</button>
    </div>
    <div id="ndv-suggestions"></div>
    <div id="ndv-map-wrap">
      <div id="ndv-map"></div>
      <div id="ndv-loading"><div class="ndv-spinner"></div><b>Harita hazırlanıyor</b><span id="ndv-loading-text">Konum alınıyor…</span></div>
      <div id="ndv-top-info">
        <div id="ndv-speed-card"><strong id="ndv-speed-val">0</strong><span>km/sa</span><small id="ndv-speed-src"></small></div>
        <div id="ndv-limit-badge"><small id="ndv-limit-est"></small><span id="ndv-limit-val">--</span></div>
        <div id="ndv-gear-badge" style="display:none"><strong id="ndv-gear-val">–</strong><small id="ndv-gear-note">vites</small></div>
        <div id="ndv-temp-badge" style="display:none"></div>
      </div>
      <div id="ndv-camera-badge">● Radar</div>
      <button id="ndv-follow-btn" type="button" aria-label="Konuma dön">◎</button>
      <div id="ndv-banner" style="display:none"></div>
      <div id="ndv-pin-card" style="display:none"></div>
      <button id="ndv-base-btn" type="button" aria-label="Harita kaynağı">🗺</button>
      <button id="ndv-night-btn" type="button" aria-label="Gece görünümü">🌓</button>
      <button id="ndv-traffic-btn" type="button" aria-label="Trafik yoğunluğu">🚦</button>
      <button id="ndv-fuel-btn" type="button" aria-label="Benzinlikler">⛽</button>
      <button id="ndv-add-station-btn" type="button" aria-label="İstasyon ekle" aria-pressed="false" style="display:none">＋</button>
      <button id="ndv-sat-btn" type="button" aria-label="Uydu görünümü">🛰</button>
      <button id="ndv-voice-btn" type="button" aria-label="Sesli yönlendirme">🔊</button>
      ${micButtonMarkup('ndv-mic')}
      <button id="ndv-expand-btn" type="button" aria-label="Haritayı tam ekran yap">⛶</button>
      <button id="ndv-offline-btn" type="button" aria-label="Bu bölgeyi internetsiz kullanım için indir">⬇</button>
      <button id="ndv-fullscreen-exit" type="button" aria-label="Tam ekrandan çık">×</button>
      <div id="ndv-turn-card"><div id="ndv-lanes"></div><div id="ndv-turn-arrow">↑</div><div class="ndv-turn-text"><strong id="ndv-turn-distance">--</strong><span id="ndv-turn-instruction">Navigasyon hazır</span><small id="ndv-turn-road"></small></div></div>
    </div>
    <div id="ndv-trip" aria-label="Hedefe kalan"><strong id="ndv-trip-time">--</strong><div><b id="ndv-trip-dist">--</b><small>kalan yol</small></div><div><b id="ndv-trip-eta">--</b><small>varış</small></div></div>
    <div id="ndv-stats">
      <div class="ndv-stat"><span>HIZ</span><strong id="ndv-stat-speed">0</strong><small>km/sa</small></div>
      <div class="ndv-stat"><span>LİMİT</span><strong id="ndv-stat-limit">--</strong><small>km/sa</small></div>
      <div class="ndv-stat"><span>TÜKETİM</span><strong id="ndv-stat-cons">--</strong><small>L/100</small></div>
      <div class="ndv-stat"><span>MESAFE</span><strong id="ndv-stat-dist">--</strong><small>km</small></div>
      <div class="ndv-stat"><span>VARIŞ</span><strong id="ndv-stat-eta">--</strong><small>ETA</small></div>
    </div>
    <div id="ndv-shortcuts"><button data-dest="locate" type="button">⌖<span>Konumum</span></button><button data-dest="home" type="button">⌂<span>Ev</span></button><button data-dest="work" type="button">▣<span>İş</span></button></div>
    <div id="ndv-fav-row"></div>
    <div id="ndv-set-favorites"><button data-set-favorite="home" type="button">⌂ Evi Ayarla</button><button data-set-favorite="work" type="button">▣ İşi Ayarla</button></div>
    <div id="ndv-summary"><div class="ndv-summary-main"><b>➤</b><div><strong id="ndv-sum-label">--</strong><small>Hedef</small></div></div><div><strong id="ndv-sum-dist">--</strong><small>Mesafe</small></div><div><strong id="ndv-sum-dur">--</strong><small>Süre</small></div></div>
    <div id="ndv-stops" style="display:none"></div>
    <div id="ndv-alts"></div>
    <div id="ndv-action-row"><button id="ndv-start-btn" type="button">➤ Başlat</button><button id="ndv-google-btn" type="button">Google Haritalar</button><button id="ndv-cancel-btn" type="button">İptal</button></div>
    <p id="ndv-msg">Navigasyon hazır.</p>
  </div>`;
  return view;
}

function injectCss() {
  if (el('ndv-style')) return;
  const style = document.createElement('style');
  style.id = 'ndv-style';
  style.textContent = `
[data-view="navigation-drive"]{width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;display:flex!important;overflow:hidden!important;box-sizing:border-box!important;padding:0!important;background:var(--sda-bg-base,#0f1218);color:var(--sda-text-primary,#fff)}
[data-view="navigation-drive"][hidden]{display:none!important}
#ndv-root{width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;padding:8px;gap:7px;overflow:hidden auto;overscroll-behavior:contain}
#ndv-search-row{display:flex;gap:7px;flex:0 0 auto}
#ndv-search-box{position:relative;display:flex;align-items:center;flex:1;min-width:0;height:44px;border:1px solid var(--sda-hairline,rgba(255,255,255,.12));border-radius:14px;background:var(--sda-bg-elevated,#191e27);overflow:hidden}
#ndv-search-box>span{margin-left:12px;font-size:21px;opacity:.7}
#ndv-input{width:100%;height:100%;padding:0 38px 0 9px;border:0;outline:0;background:transparent;color:inherit;font-size:14px}
#ndv-clear-search{position:absolute;right:4px;border:0;background:none;color:#8992a3;font-size:20px;width:34px;height:34px}
.ndv-btn{height:44px;padding:0 16px;border:0;border-radius:14px;background:#16a34a;color:#fff;font-weight:800}
#ndv-suggestions{display:none;max-height:220px;overflow:auto;flex:0 0 auto;border:1px solid var(--sda-hairline,rgba(255,255,255,.12));border-radius:13px;background:var(--sda-bg-elevated,#191e27);box-shadow:0 12px 30px #0005}
#ndv-suggestions .ndv-sug{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:12px;text-align:left;border:0;border-bottom:1px solid var(--sda-hairline,rgba(255,255,255,.08));background:none;color:inherit;font-size:13px}
#ndv-map-wrap{position:relative;flex:1 0 0;min-width:0;min-height:270px;overflow:hidden;border-radius:18px;border:1px solid var(--sda-hairline,rgba(255,255,255,.12));background:#1b2028}
#ndv-map{position:absolute;inset:0;width:100%;height:100%}
#ndv-loading{position:absolute;inset:0;z-index:20;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;background:#080c12dd;color:#fff}
#ndv-loading.hidden{display:none}
.ndv-spinner{width:28px;height:28px;border:3px solid #ffffff30;border-top-color:#22c55e;border-radius:50%;animation:ndvspin .8s linear infinite}
@keyframes ndvspin{to{transform:rotate(360deg)}}
#ndv-top-info{position:absolute;top:10px;left:10px;z-index:10;display:flex;gap:8px;align-items:center;pointer-events:none}
#ndv-speed-card{width:64px;height:64px;border-radius:50%;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0e1118eb;border:3px solid #ffffff40;transition:border-color .2s,background .2s}
#ndv-speed-card.over{border-color:#ff3b30;background:#5a0f0cee}
#ndv-speed-card strong{font-size:22px;line-height:1;color:#fff}
#ndv-speed-card span{font-size:8px;color:#bbb}
#ndv-speed-card small{font-size:7px;font-weight:800;color:#6ee7a0;line-height:1}
#ndv-speed-card small.gps{color:#fbbf24}
#ndv-limit-badge{position:relative;width:54px;height:54px;border-radius:50%;background:#fff;border:5px solid #e02020;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 8px #0005}
#ndv-limit-val{color:#111;font-weight:900;font-size:19px;line-height:1}
#ndv-limit-est{position:absolute;top:-6px;right:-4px;font-size:13px;font-weight:900;color:#fff;text-shadow:0 0 3px #000,0 0 3px #000}
#ndv-gear-badge{min-width:46px;height:50px;padding:0 7px;box-sizing:border-box;border-radius:14px;background:#0e1118eb;border:2px solid #ffffff40;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;white-space:nowrap}
#ndv-temp-badge{z-index:5;align-self:center;padding:6px 9px;border-radius:11px;background:#0e1118eb;border:2px solid #ffffff40;color:#fff;font-size:13px;font-weight:800;white-space:nowrap;pointer-events:none}
#ndv-gear-badge strong{font-size:23px;line-height:1;font-weight:900}
#ndv-gear-badge small{margin-top:2px;font-size:9px;font-weight:800;color:#bbb;line-height:1}
#ndv-gear-badge:is(.up,.down){min-width:62px;height:62px;border-width:3px;animation:ndvgear .7s steps(1) infinite}
#ndv-gear-badge.up{--gear:#22c55e;--gear-ink:#04210f}
#ndv-gear-badge.down{--gear:#ff8a3d;--gear-ink:#2a1200}
#ndv-gear-badge:is(.up,.down) strong{font-size:18px}
#ndv-gear-badge:is(.up,.down) small{color:inherit;font-size:21px;font-weight:900}
@keyframes ndvgear{0%{background:var(--gear);border-color:#fff;color:var(--gear-ink)}50%{background:#0e1118;border-color:var(--gear);color:#fff}}
#ndv-camera-badge{display:none;position:absolute;right:10px;bottom:120px;z-index:10;background:#dc2626e8;color:#fff;padding:7px 11px;border-radius:10px;font-size:12px;font-weight:800}
#ndv-night-btn,#ndv-follow-btn,#ndv-voice-btn,#ndv-sat-btn,#ndv-fuel-btn,#ndv-traffic-btn,#ndv-base-btn{position:absolute;right:10px;z-index:15;width:46px;height:46px;border:0;border-radius:50%;background:#0e1118eb;color:#fff;font-size:21px}
#ndv-follow-btn{bottom:10px}
#ndv-root .ndv-mic{position:absolute;right:64px;bottom:10px;z-index:15;width:46px;height:46px;background:#0e1118eb;color:#fff}
#ndv-root:not(.ndv-fullscreen) .ndv-mic{right:100px;bottom:8px;width:40px;height:40px}
#ndv-mini .ndv-mic{display:none}
#ndv-follow-btn.active{outline:3px solid #22c55e}
#ndv-voice-btn{bottom:64px;font-size:18px}
#ndv-sat-btn{bottom:118px;font-size:18px}
#ndv-fuel-btn{bottom:172px;font-size:18px}
#ndv-traffic-btn{bottom:226px;font-size:18px}
#ndv-base-btn{bottom:280px;font-size:18px}
#ndv-root #ndv-night-btn{right:64px;bottom:64px;font-size:18px}
#ndv-root:not(.ndv-fullscreen) :is(#ndv-expand-btn,#ndv-offline-btn){position:absolute;bottom:146px;z-index:15;width:40px;height:40px;padding:0;border:0;border-radius:50%;background:#0e1118eb;color:#fff;font-size:18px}
#ndv-root:not(.ndv-fullscreen) #ndv-expand-btn{right:8px}
#ndv-root:not(.ndv-fullscreen) #ndv-offline-btn{right:54px}
#ndv-root.ndv-fullscreen :is(#ndv-expand-btn,#ndv-offline-btn),#ndv-mini :is(#ndv-expand-btn,#ndv-offline-btn){display:none}
#ndv-base-btn.active{outline:3px solid #FFD54A}
#ndv-root:not(.ndv-fullscreen) :is(#ndv-night-btn,#ndv-follow-btn,#ndv-voice-btn,#ndv-sat-btn,#ndv-fuel-btn,#ndv-traffic-btn,#ndv-base-btn){width:40px;height:40px;font-size:16px}
#ndv-root:not(.ndv-fullscreen) #ndv-follow-btn{bottom:8px;right:8px}
#ndv-root:not(.ndv-fullscreen) #ndv-voice-btn{bottom:54px;right:8px}
#ndv-root:not(.ndv-fullscreen) #ndv-sat-btn{bottom:100px;right:8px}
#ndv-root:not(.ndv-fullscreen) #ndv-fuel-btn{bottom:8px;right:54px}
#ndv-root:not(.ndv-fullscreen) #ndv-traffic-btn{bottom:54px;right:54px}
#ndv-root:not(.ndv-fullscreen) #ndv-base-btn{bottom:100px;right:54px}
/* Yalnızca benzinlikler açıkken, ⛽ düğmesinin solunda. */
#ndv-add-station-btn{position:absolute;right:62px;bottom:175px;z-index:15;width:40px;height:40px;padding:0;border:0;border-radius:50%;background:#0e1118eb;color:#FFD54A;font-size:22px;font-weight:900;line-height:1}
#ndv-add-station-btn.active{background:#FFD54A;color:#1c1500}
#ndv-root:not(.ndv-fullscreen) #ndv-night-btn{right:100px;bottom:54px}
#ndv-root:not(.ndv-fullscreen) #ndv-add-station-btn{right:146px;bottom:8px}
#ndv-traffic-btn.active{outline:3px solid #22c55e}
#ndv-lanes{display:none;position:absolute;left:0;top:calc(100% + 6px);gap:5px;z-index:12}
#ndv-lanes .ln{min-width:34px;height:40px;padding:0 5px;border-radius:9px;background:#0e1118f2;color:#8992a3;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:900;border:2px solid transparent}
#ndv-lanes .ln.on{color:#fff;border-color:#22c55e;background:#143d24f2}
#ndv-fuel-btn.active{outline:3px solid #FFD54A}
.ndv-fuel-price{position:absolute;left:50%;top:-30px;transform:translateX(-50%);padding:2px 6px;border-radius:8px;background:#FFD54A;color:#1c1500;font-size:11px;font-weight:900;border:1.5px solid #1c1500;white-space:nowrap;text-align:center;line-height:1.15;z-index:2}
.ndv-fuel-price span{display:block;font-size:10px}
.ndv-zoom-far .ndv-fuel-price{display:none}
#ndv-banner{position:absolute;left:10px;right:66px;bottom:84px;z-index:21;padding:10px 12px;border-radius:12px;background:#FFD54A;color:#1c1500;font-size:14px;font-weight:800;box-shadow:0 6px 18px #0007}
#ndv-pin-card{position:absolute;left:10px;right:66px;bottom:10px;z-index:20;padding:10px;border-radius:14px;background:#0e1118f2;color:#fff;box-shadow:0 8px 24px #0008;display:flex;flex-direction:column;gap:8px}
#ndv-pin-card input{width:100%;box-sizing:border-box;padding:9px 10px;border-radius:9px;border:1px solid #ffffff30;background:#1b212c;color:#fff;font-size:14px;font-weight:700}
#ndv-pin-card small{color:#aab1be;font-size:11px}
#ndv-pin-card .ndv-pin-row{display:flex;flex-wrap:wrap;gap:6px}
#ndv-pin-card button{flex:1 1 28%;padding:9px 4px;border:0;border-radius:9px;font-size:12px;font-weight:800;background:#2b3442;color:#fff}
#ndv-pin-card button.go{background:#FF8A3D;color:#1b1206}
#ndv-pin-card button.x{flex:0 0 38px}
#ndv-pin-card{max-height:calc(100% - 20px);box-sizing:border-box;overflow-y:auto}
.ndv-brands{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:6px;max-height:min(260px,40vh);overflow-y:auto}
#ndv-pin-card .ndv-brands button{display:flex;align-items:center;gap:7px;min-width:0;padding:7px 8px;text-align:left}
#ndv-pin-card .ndv-brands button.on{outline:2px solid #FF8A3D;outline-offset:-2px}
.ndv-brands span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ndv-suggestions .ndv-del{flex:0 0 auto;padding:6px 10px;margin:-6px -6px -6px 0;font-size:16px;color:#8992a3}
#ndv-sat-btn.active{outline:3px solid #3b9bff}
#ndv-voice-btn.off{opacity:.55}
#ndv-fullscreen-exit{display:none;position:absolute;right:10px;top:10px;z-index:30;width:42px;height:42px;border:0;border-radius:50%;background:#0e1118dd;color:#fff;font-size:24px}
#ndv-turn-card{display:none;position:absolute;left:10px;right:62px;top:84px;z-index:12;min-width:0;align-items:center;gap:12px;padding:10px 13px;border-radius:15px;background:#0e1118f2;color:#fff;box-shadow:0 4px 18px #0006}
#ndv-turn-arrow{width:48px;height:48px;flex:0 0 48px;border-radius:13px;display:flex;align-items:center;justify-content:center;background:#22c55e;color:#06210f;font-size:31px;font-weight:900;line-height:1}
.ndv-turn-text{min-width:0}
.ndv-turn-text strong,.ndv-turn-text span,.ndv-turn-text small{display:block}
.ndv-turn-text strong{font-size:21px;line-height:1.05}
.ndv-turn-text span{font-size:13px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ndv-turn-text small{font-size:10px;color:#aeb6c5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#ndv-stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:5px;flex:0 0 auto}
.ndv-stat{min-width:0;padding:7px 3px;text-align:center;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:11px;background:var(--sda-bg-elevated,#191e27);overflow:hidden}
.ndv-stat span,.ndv-stat small{display:block;font-size:7px;color:var(--sda-text-muted,#8992a3)}
.ndv-stat strong{display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#ndv-shortcuts,#ndv-set-favorites{display:flex;gap:7px;flex:0 0 auto}
#ndv-fav-row{display:none;gap:7px;flex:0 0 auto;overflow-x:auto;padding-bottom:2px}
#ndv-fav-row button{flex:0 0 auto;max-width:46vw;padding:8px 12px;border:1px solid #ffd54a;border-radius:14px;background:#ffd54a;color:#1c1500;font-size:12px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ndv-fav-pin{font-size:20px;line-height:20px;color:#ffb400;text-shadow:0 1px 3px #000a}
#ndv-shortcuts button{flex:1;padding:9px 4px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:11px;background:var(--sda-bg-elevated,#191e27);color:inherit;font-size:11px;font-weight:700}
#ndv-shortcuts button span{display:block}
#ndv-set-favorites button{flex:1;padding:8px 6px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:11px;background:var(--sda-bg-elevated,#191e27);color:var(--sda-text-muted,#aab1be);font-size:10px;font-weight:700}
#ndv-stops{flex:0 0 auto;padding:8px 10px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:13px;background:var(--sda-bg-elevated,#191e27)}
#ndv-stops .st-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;font-size:11px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:var(--sda-text-muted,#8992a3)}
#ndv-stops .st-head button{padding:6px 10px;border:0;border-radius:10px;background:#FF8A3D;color:#1b1206;font-size:11px;font-weight:800}
#ndv-stops .st-row{display:flex;align-items:center;gap:6px;padding:5px 0;border-top:1px solid var(--sda-hairline,rgba(255,255,255,.08));font-size:13px}
#ndv-stops .st-row b{flex:0 0 22px;height:22px;border-radius:50%;background:#FF8A3D;color:#1b1206;display:flex;align-items:center;justify-content:center;font-size:12px}
#ndv-stops .st-row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ndv-stops .st-row button{flex:0 0 34px;height:30px;border:0;border-radius:8px;background:#2b3442;color:#fff;font-size:14px}
#ndv-suggestions .ndv-add{flex:0 0 auto;padding:6px 10px;margin:-6px -6px -6px 0;font-size:12px;font-weight:800;color:#FF8A3D}
#ndv-summary{display:none;align-items:center;gap:10px;min-width:0;flex:0 0 auto;padding:9px 10px;border:1px solid var(--sda-hairline,rgba(255,255,255,.1));border-radius:13px;background:var(--sda-bg-elevated,#191e27)}
.ndv-summary-main{display:flex;align-items:center;gap:8px;flex:1;min-width:0}
.ndv-summary-main>div{min-width:0}
.ndv-summary-main strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.ndv-summary-main small,#ndv-summary>div:not(.ndv-summary-main) small{display:block;font-size:8px;color:#8992a3}
#ndv-summary>div:not(.ndv-summary-main){flex:0 0 auto;text-align:right;min-width:58px}
#ndv-summary>div:not(.ndv-summary-main) strong{font-size:12px;white-space:nowrap}
#ndv-action-row{display:none;gap:7px;flex:0 0 auto}
#ndv-start-btn{flex:1;padding:12px;border:0;border-radius:13px;background:#16a34a;color:#fff;font-size:14px;font-weight:900}
#ndv-google-btn{padding:12px;border:0;border-radius:13px;background:#1a73e8;color:#fff;font-size:13px;font-weight:800}
#ndv-cancel-btn{padding:12px 14px;border:0;border-radius:13px;background:#ff5a5f22;color:#ff5a5f;font-weight:800}
/* Rota hazırken o an gerekmeyen kutular (hız/limit zaten haritada) yer kaplamaz, Başlat hep görünür. */
#ndv-root.ndv-route-ready:not(.ndv-fullscreen) :is(#ndv-stats,#ndv-shortcuts,#ndv-fav-row,#ndv-set-favorites){display:none!important}
#ndv-msg{margin:0;text-align:center;font-size:10px;color:#8992a3}
.ndv-car{pointer-events:none;will-change:transform;z-index:3}
.ndv-sign{width:30px;height:30px;border-radius:50%;background:#fff;border:3.5px solid #e02020;color:#111;display:flex;align-items:center;justify-content:center;font:900 12px/1 system-ui,sans-serif;box-shadow:0 1px 4px #0006}
.ndv-dest{font-size:30px;line-height:1;filter:drop-shadow(0 2px 3px rgba(0,0,0,.5))}
.ndv-cam{width:22px;height:22px;border-radius:6px;background:#dc2626;color:#fff;display:flex;align-items:center;justify-content:center;font:900 12px/1 system-ui;border:2px solid #fff}
#ndv-root.ndv-fullscreen{position:fixed;inset:0;z-index:99999;width:100vw!important;height:100dvh!important;padding:0!important;gap:0!important;background:#10141b}
#ndv-root.ndv-fullscreen #ndv-search-row,#ndv-root.ndv-fullscreen #ndv-suggestions,#ndv-root.ndv-fullscreen #ndv-stats,#ndv-root.ndv-fullscreen #ndv-shortcuts,#ndv-root.ndv-fullscreen #ndv-set-favorites,#ndv-root.ndv-fullscreen #ndv-fav-row,#ndv-root.ndv-fullscreen #ndv-summary,#ndv-root.ndv-fullscreen #ndv-action-row,#ndv-root.ndv-fullscreen #ndv-msg{display:none!important}
#ndv-root.ndv-fullscreen #ndv-map-wrap{border:0;border-radius:0;flex:1 1 auto}
#ndv-root.ndv-fullscreen #ndv-fullscreen-exit{display:block}
/* Hedefe kalan süre, yol ve varış saati: dikeyde haritanın altında, yatayda sol altta. */
#ndv-trip{display:none}
#ndv-root.ndv-fullscreen #ndv-trip.on{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;gap:14px;padding:11px 20px calc(11px + env(safe-area-inset-bottom,0px));background:#0e1118;color:#fff;font-variant-numeric:tabular-nums;white-space:nowrap}
#ndv-trip strong{font-size:27px;line-height:1.1;font-weight:800;color:#3ddc84}
#ndv-trip div{text-align:right}
#ndv-trip b{display:block;font-size:20px;line-height:1.15;font-weight:800}
#ndv-trip small{font-size:12px;color:#aab3c2}
#ndv-mini #ndv-trip{display:none!important}
#ndv-root.ndv-fullscreen #ndv-top-info{top:max(10px,env(safe-area-inset-top))}
#ndv-root.ndv-fullscreen #ndv-turn-card{top:calc(max(10px,env(safe-area-inset-top)) + 76px);right:62px}
#ndv-root.ndv-fullscreen #ndv-fullscreen-exit{top:max(10px,env(safe-area-inset-top))}
@media(orientation:landscape){
#ndv-root:not(.ndv-fullscreen){display:grid;grid-template-columns:minmax(0,1fr) 230px;grid-auto-rows:min-content;align-content:start;column-gap:8px;row-gap:6px;padding:6px;overflow-y:auto}
#ndv-root:not(.ndv-fullscreen)>*{grid-column:2;min-width:0}
#ndv-root:not(.ndv-fullscreen)>#ndv-map-wrap{grid-column:1;grid-row:1/12;align-self:start;height:calc(100dvh - 12px);min-height:0}
#ndv-root:not(.ndv-fullscreen) #ndv-stats{grid-template-columns:repeat(3,minmax(0,1fr))}
#ndv-root:not(.ndv-fullscreen) .ndv-stat{padding:5px 2px}
#ndv-root:not(.ndv-fullscreen) #ndv-set-favorites{display:none}
#ndv-root:not(.ndv-fullscreen) #ndv-search-box,.ndv-btn{height:38px}
/* Rota hazırken: Başlat hemen aramanın altında; o an gerekmeyen kutular (hız/limit zaten haritada) yer kaplamaz. */
#ndv-root:not(.ndv-fullscreen)>#ndv-search-row{order:-3}
#ndv-root:not(.ndv-fullscreen)>#ndv-suggestions{order:-2}
#ndv-root:not(.ndv-fullscreen)>#ndv-action-row{order:-1;flex-wrap:wrap}
#ndv-root:not(.ndv-fullscreen) #ndv-start-btn{flex:1 0 100%}
#ndv-root:not(.ndv-fullscreen) :is(#ndv-google-btn,#ndv-cancel-btn){flex:1 1 auto;padding:9px 8px}
#ndv-turn-card{top:78px}
#ndv-root.ndv-fullscreen #ndv-trip.on{position:absolute;z-index:14;left:calc(max(10px,env(safe-area-inset-left)));bottom:max(10px,env(safe-area-inset-bottom));padding:8px 16px;gap:18px;border-radius:15px;background:#0e1118eb}
#ndv-trip strong{font-size:23px}
#ndv-trip b{font-size:17px}
}
/* Yatay sürüş: dönüş kartı küçük, yarı saydam ve hız rozetlerinin YANINDA; harita görünür kalır. */
@media(orientation:landscape) and (max-height:520px){
#ndv-root #ndv-top-info{left:max(10px,env(safe-area-inset-left))}
/* Dönüş kartına yer kalsın diye vites, hız rozetinin altında. */
#ndv-root #ndv-gear-badge{position:absolute;top:72px;left:9px}
#ndv-root #ndv-temp-badge{position:absolute;top:142px;left:9px}
/* Sağ kenarı ekran ortasındaki yolun soluna kadar gelir: rota çizgisi hiç örtülmez. */
#ndv-root #ndv-turn-card,#ndv-root.ndv-fullscreen #ndv-turn-card{left:calc(max(10px,env(safe-area-inset-left)) + 136px);right:auto;top:max(10px,env(safe-area-inset-top));width:max-content;box-sizing:border-box;max-width:max(170px,calc(50% - max(10px,env(safe-area-inset-left)) - 136px - 26px));padding:6px 10px;gap:9px;border-radius:13px;background:#0e1118b8;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
#ndv-root #ndv-turn-arrow{width:36px;height:36px;flex-basis:36px;font-size:23px;border-radius:10px}
#ndv-root .ndv-turn-text strong{font-size:17px}
#ndv-root .ndv-turn-text span{font-size:12px;line-height:1.2;white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
#ndv-root .ndv-turn-text small{display:none}
}
/* Küçük pencere (uygulama içinde ve Android'in üstte duran penceresinde): harita + dönüş + hız. */
#ndv-mini{display:none;container-type:size}
#ndv-mini[data-mode="mini"]{display:block;position:fixed;right:max(12px,env(safe-area-inset-right));bottom:calc(84px + env(safe-area-inset-bottom,0px));width:172px;height:215px;z-index:9000;border-radius:18px;overflow:hidden;background:#10141b;box-shadow:0 0 0 2px #22c55e,0 10px 30px #000a;touch-action:none}
#ndv-mini[data-mode="pip"]{display:block;position:fixed;inset:0;z-index:100020;background:#10141b}
#ndv-mini-close{display:none}
#ndv-mini[data-mode="mini"] #ndv-mini-close{display:block;position:absolute;right:5px;bottom:5px;z-index:100;width:34px;height:34px;border:0;border-radius:50%;background:#0e1118dd;color:#fff;font-size:20px;line-height:1}
#ndv-mini #ndv-root,#ndv-mini #ndv-root.ndv-fullscreen{position:absolute;inset:0;z-index:0;display:block;width:100%!important;height:100%!important;padding:0!important}
#ndv-mini #ndv-root>:not(#ndv-map-wrap){display:none!important}
#ndv-mini #ndv-root #ndv-map-wrap{position:absolute;inset:0;width:100%;height:100%;min-height:0;border:0;border-radius:0;pointer-events:none}
#ndv-mini #ndv-map-wrap>:not(#ndv-map,#ndv-top-info,#ndv-turn-card,#ndv-gear-badge),#ndv-mini #ndv-lanes,#ndv-mini .maplibregl-control-container{display:none!important}
#ndv-mini #ndv-root #ndv-gear-badge{top:auto;left:auto;right:3cqw;bottom:calc(3cqw + 38px)}
#ndv-mini #ndv-root #ndv-turn-card{left:0;right:0;top:0;width:auto;max-width:none;box-sizing:border-box;gap:4cqw;padding:3cqw 4cqw;border-radius:0;background:#0e1118e8}
#ndv-mini #ndv-root #ndv-turn-arrow{width:19cqw;height:19cqw;flex:0 0 19cqw;font-size:13cqw;border-radius:5cqw}
#ndv-mini #ndv-root .ndv-turn-text strong{font-size:12cqw}
#ndv-mini #ndv-root .ndv-turn-text span{font-size:6.6cqw;line-height:1.15;white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
#ndv-mini #ndv-root .ndv-turn-text small{display:none}
#ndv-mini #ndv-root #ndv-top-info{left:3cqw;top:auto;bottom:3cqw;gap:2.5cqw}
#ndv-mini #ndv-speed-card{width:25cqw;height:25cqw;box-sizing:border-box;border-width:1.4cqw}
#ndv-mini #ndv-speed-card strong{font-size:10.5cqw}
#ndv-mini #ndv-speed-card span{font-size:4.5cqw}
#ndv-mini #ndv-speed-card small{display:none}
#ndv-mini #ndv-limit-badge{width:22cqw;height:22cqw;box-sizing:border-box;border-width:2.2cqw}
#ndv-mini #ndv-limit-val{font-size:9cqw}
#ndv-suggestions .ndv-sug b{display:block;font-size:13px}
#ndv-suggestions .ndv-sug small{display:block;margin-top:2px;font-size:11px;color:var(--sda-text-muted,#8992a3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:62vw}
#ndv-suggestions .ndv-src{display:inline-block;margin-top:3px;padding:1px 6px;border-radius:6px;font-style:normal;font-size:9.5px;font-weight:800;background:#2b3442;color:#c9d1de}
#ndv-suggestions .ndv-src-google{background:#e8f0fe;color:#174ea6}
#ndv-suggestions .ndv-src-tomtom{background:#fde7e7;color:#8a1c1c}
#ndv-suggestions .ndv-src-fav{background:#ffd54a;color:#2a2000}
#ndv-suggestions .ndv-src-recent{background:#e3f4e6;color:#1d5a2b}
#ndv-suggestions .ndv-sug em{flex:0 0 auto;font-style:normal;font-size:11px;font-weight:800;color:var(--sda-accent,#FF8A3D)}
.ndv-chips{display:flex;gap:6px;overflow-x:auto;padding:8px;scrollbar-width:none}
.ndv-chip{flex:0 0 auto;padding:7px 11px;border:1px solid var(--sda-hairline,rgba(255,255,255,.14));border-radius:999px;background:none;color:inherit;font-size:12px;font-weight:700}
.ndv-sug-head{padding:6px 12px 2px;font-size:10px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:var(--sda-text-muted,#8992a3)}
#ndv-alts{display:none;gap:6px;flex:0 0 auto;overflow-x:auto;scrollbar-width:none}
#ndv-alts button{flex:0 0 auto;padding:8px 12px;border:1px solid var(--sda-hairline,rgba(255,255,255,.14));border-radius:12px;background:var(--sda-bg-elevated,#191e27);color:inherit;font-size:12px;font-weight:700;text-align:left}
#ndv-alts button small{display:block;font-size:10px;font-weight:600;color:var(--sda-text-muted,#8992a3)}
#ndv-alts button.on{border-color:#3b9bff;background:#3b9bff22}
#ndv-root.ndv-fullscreen #ndv-alts{display:none!important}
@media(max-width:380px){#ndv-turn-card{left:6px}.ndv-turn-text strong{font-size:18px}.ndv-turn-text span{font-size:11px}#ndv-speed-card{width:56px;height:56px}}
.maplibregl-ctrl-attrib{font-size:9px!important}
`;
  document.head.appendChild(style);
}

/* ------------------------------------------------------------------ harita */

/** Göstergenin en büyük kenarı (px); araç bunun yaklaşık üçte ikisi uzunluğundadır. */
const CAR_SIZE = 124;

/** Harita uzaklaştıkça araç da küçülür (haritadan yavaş: uzakta da seçilebilsin). */
function carSize() {
  const size = 106 * 2 ** ((S.map.getZoom() - 17.5) * 0.35);
  return Math.min(CAR_SIZE, Math.max(40, size)) * (S.mini ? 0.8 : 1);
}

/** Aracı haritanın o anki eğimi ve aracın ekrandaki yönüyle çizer; açı değişmedikçe yeniden çizilmez. */
function drawCar(force = false) {
  const canvas = S.carEl;
  if (!canvas || !S.map) return;
  const size = carSize();
  if (Math.abs(size - (S.carSize ?? 0)) > 0.4) { S.carSize = size; canvas.style.width = canvas.style.height = `${size.toFixed(1)}px`; }
  const pitch = S.map.getPitch();
  const bearing = shortestDelta(S.map.getBearing(), S.viewHeading);
  if (!force && Math.abs(pitch - S.carPitch) < 0.3 && Math.abs(shortestDelta(S.carBearing, bearing)) < 0.3) return;
  S.carPitch = pitch;
  S.carBearing = bearing;
  drawVehicle(canvas, { ...getVehicleMarker(), pitch, bearing });
}

function carElement() {
  const canvas = document.createElement('canvas');
  canvas.className = 'ndv-car';
  canvas.width = canvas.height = Math.round(CAR_SIZE * Math.min(3, window.devicePixelRatio || 1));
  return canvas;
}

function addRouteLayers() {
  const map = S.map;
  if (!map || map.getSource('route')) return;
  map.addSource('route', { type: 'geojson', data: lineData(S.coords.slice(S.progress)) });
  map.addSource('alt-routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('route-traffic', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'alt-routes-line', type: 'line', source: 'alt-routes', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#8d99ab', 'line-width': 6, 'line-opacity': 0.75 } });
  map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0b3d91', 'line-width': 11, 'line-opacity': 0.9 } });
  map.addLayer({ id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#3b9bff', 'line-width': 7 } });
  map.addLayer({ id: 'route-traffic-line', type: 'line', source: 'route-traffic', layout: { 'line-cap': 'butt', 'line-join': 'round' }, paint: { 'line-color': ['match', ['to-string', ['get', 'mag']], '1', '#ffb000', '2', '#ff6a00', '3', '#e5251d', '4', '#8b0a1a', ...Object.entries(TRAFFIC_COLORS).flat(), '#ffb000'], 'line-width': 7 } });
}

function lineData(latLonCoords) {
  return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: latLonCoords.map(([lat, lon]) => [lon, lat]) } };
}

function updateRouteLine() {
  const source = S.map?.getSource('route');
  if (source) source.setData(lineData(S.coords.slice(Math.max(0, S.progress - 1))));
  // Trafik yoğunluğu olan kısımlar rota üstünde sarı/turuncu/kırmızı boyanır (yalnızca önümüzdeki kısımlar).
  const tsrc = S.map?.getSource('route-traffic');
  if (tsrc) {
    const feats = (S.route?.traffic ?? []).filter((t) => t.to > S.progress && t.mag >= 1).map((t) => {
      const from = Math.max(t.from, S.progress - 1);
      return { type: 'Feature', properties: { mag: Math.min(4, t.mag) }, geometry: { type: 'LineString', coordinates: S.coords.slice(from, t.to + 1).map(([lat, lon]) => [lon, lat]) } };
    }).filter((f) => f.geometry.coordinates.length > 1);
    // Trafik açıkken rotanın ilerisi canlı duruma göre boyanır (yeşil/sarı/kırmızı); hesaplama anındaki bilginin üstüne çizilir.
    if (S.trafficOn && S.liveTraffic?.route === S.route) {
      const start = S.cum[Math.max(0, S.progress - 1)] ?? 0;
      for (const r of S.liveTraffic.ranges) {
        if (r.to <= start + 1) continue;
        feats.push(({ ...lineData(sliceRoute(S.coords, S.cum, Math.max(start, r.from), r.to)), properties: { mag: r.cls } }));
      }
    }
    tsrc.setData({ type: 'FeatureCollection', features: feats });
  }
}

const ROUTE_TRAFFIC_REFRESH_MS = 120000;

/** Rotanın canlı trafik rengini yeniler: rota değişince hemen, sürüş boyunca 2 dakikada bir. */
async function refreshRouteTraffic() {
  const route = S.route;
  if (!S.trafficOn || !hasTomTom() || !route || S.coords.length < 2 || document.visibilityState !== 'visible') return;
  if (S.routeTrafficFor === route && Date.now() - S.routeTrafficAt < ROUTE_TRAFFIC_REFRESH_MS) return;
  S.routeTrafficFor = route;
  S.routeTrafficAt = Date.now();
  try {
    const ranges = await loadRouteTraffic(S.coords, S.cum, S.cum[S.progress] ?? 0);
    if (S.route !== route) return; // bu arada rota değişti
    S.liveTraffic = { route, ranges };
    updateRouteLine();
  } catch (error) {
    logWarn('navigation', 'Rotanın trafik durumu alınamadı', error);
  }
}

/** Rota çizgisini en çok ~1,2 sn'de bir ve yalnızca ilerleme değiştiyse yeniler (her konumda tüm rotayı yeniden yüklemek takılma yaratıyordu). */
function updateRouteLineThrottled() {
  const now = Date.now();
  if (S.progress === S.routeDrawnProgress || now - S.routeDrawnAt < 1200) return;
  S.routeDrawnAt = now;
  S.routeDrawnProgress = S.progress;
  updateRouteLine();
}

const SATELLITE_PROTOCOL = 'sda-uydu';

/**
 * Uydu karesi. Kırsalda yakın ölçek görüntüsü yoksa sunucu "Map data not yet available" yazılı kare gönderiyordu;
 * blankTile=false ile "yok" der. Harita, 404 alınca bir üst ölçeğin gerçek görüntüsünü büyüterek gösterir.
 */
async function loadSatelliteTile({ url }, abortController) {
  const path = url.slice(SATELLITE_PROTOCOL.length + 3);
  let response = null;
  try {
    response = await fetch(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${path}?blankTile=false`, { signal: abortController.signal });
  } catch (error) {
    if (abortController.signal.aborted) throw error;
    // Sunucunun "yok" yanıtında CORS başlığı olmadığından tarayıcı onu ağ hatası gibi bildirir: aşağıda 404 sayılır.
  }
  if (!response?.ok) throw Object.assign(new Error('Uydu karesi yok'), { status: 404 });
  return { data: await response.arrayBuffer() };
}

/** Uydu görünümü: Esri World Imagery karoları, etiketlerin ALTINA ve rota çizgisinin altına eklenir. */
function applyMapType() {
  const map = S.map;
  if (!map || !S.ready) return;
  const satellite = S.satellite && !S.offlineMap; // uydu görüntüsü telefona inmez
  if (satellite && !map.getSource('sat')) {
    map.addSource('sat', {
      type: 'raster',
      tiles: [`${SATELLITE_PROTOCOL}://{z}/{y}/{x}`],
      tileSize: 256,
      maxzoom: 19,
      attribution: 'Esri, Maxar, Earthstar Geographics',
    });
    const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol');
    const before = firstSymbol?.id ?? (map.getLayer('alt-routes-line') ? 'alt-routes-line' : undefined);
    map.addLayer({ id: 'sat-layer', type: 'raster', source: 'sat' }, before);
  }
  ensureBuildings3d(map);
  hideDrawnRoads(map, satellite);
  applyTraffic();
  if (map.getLayer('sat-layer')) map.setLayoutProperty('sat-layer', 'visibility', satellite ? 'visible' : 'none');
  el('ndv-sat-btn')?.classList.toggle('active', S.satellite);
  applyNight();
}

const NIGHT_MODES = { auto: ['🌓', 'Harita rengi: otomatik (güneşe göre)'], night: ['🌙', 'Harita rengi: gece'], day: ['☀️', 'Harita rengi: gündüz'] };

/** Gece görünümü: seçime göre ya da otomatik modda bulunulan yerde güneş battıysa. */
function applyNight() {
  const button = el('ndv-night-btn');
  if (button) button.textContent = (NIGHT_MODES[S.nightMode] ?? NIGHT_MODES.auto)[0];
  if (!S.map || !S.ready) return;
  const pos = S.lastPos ?? getLastPosition() ?? getStoredPosition();
  const lat = pos?.latitude ?? pos?.lat ?? 39;
  const lon = pos?.longitude ?? pos?.lon ?? 35;
  applyNightColors(S.map, S.nightMode === 'night' || (S.nightMode !== 'day' && isNightAt(lat, lon)));
}

function toggleNightMode() {
  S.nightMode = { auto: 'night', night: 'day', day: 'auto' }[S.nightMode] ?? 'auto';
  try { localStorage.setItem('sda.nav.night', S.nightMode); } catch { /* önemsiz */ }
  applyNight();
  banner(NIGHT_MODES[S.nightMode][1], 2500);
}

const OWN_LAYERS = ['sat-layer', 'alt-routes-line', 'route-casing', 'route-line', 'route-traffic-line', 'traffic-flow-layer'];

/**
 * Uyduda harita stilinin çizdiği yol, alan ve binalar gizlenir: gerçek yol zaten görüntüde vardır, çizilen yol ise başka
 * kaynaktan geldiğinden kırsalda görüntüden ve rotadan onlarca metre ayrı düşebiliyordu. Yer ve yol adları kalır.
 */
function hideDrawnRoads(map, satellite) {
  if (!map.getLayer('sat-layer')) return;
  const layers = map.getStyle().layers;
  const above = layers.slice(layers.findIndex((l) => l.id === 'sat-layer') + 1);
  for (const { id, type, layout } of above) {
    if (type === 'symbol' || OWN_LAYERS.includes(id)) continue;
    if (satellite && layout?.visibility !== 'none') { map.setLayoutProperty(id, 'visibility', 'none'); S.satHidden.add(id); }
    if (!satellite && S.satHidden.has(id)) { map.setLayoutProperty(id, 'visibility', 'visible'); S.satHidden.delete(id); }
  }
}

/** 3D binalar: stilde yoksa/gizliyse OpenMapTiles 'building' katmanından kendi extrusion katmanımızı ekler. */
function ensureBuildings3d(map) {
  try {
    const layers = map.getStyle()?.layers ?? [];
    const existing = layers.filter((l) => l.type === 'fill-extrusion');
    existing.forEach((l) => map.setLayoutProperty(l.id, 'visibility', 'visible'));
    if (existing.length || map.getLayer('ndv-buildings-3d') || S.baseMap !== 'osm') return;
    const src = Object.entries(map.getStyle().sources ?? {}).find(([, v]) => v.type === 'vector')?.[0];
    if (!src) return;
    map.addLayer({
      id: 'ndv-buildings-3d', type: 'fill-extrusion', source: src, 'source-layer': 'building', minzoom: 14,
      paint: {
        'fill-extrusion-color': '#d6d2c8',
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.85,
      },
    });
  } catch (error) { logWarn('navigation', '3D bina katmanı eklenemedi', error); }
}

/** Canlı trafik yoğunluğu: TomTom trafik akışı karoları yolların üstüne renkli çizgi olarak bindirilir. */
function applyTraffic() {
  const map = S.map;
  if (!map || !S.ready) return;
  // Rota varken yalnızca rota renklenir (bkz. refreshRouteTraffic): karşı şerit ve çevre yollar da boyanınca rota seçilemiyordu.
  const allRoads = S.trafficOn && !S.coords.length;
  if (allRoads && hasTomTom() && !map.getSource('traffic-flow')) {
    map.addSource('traffic-flow', {
      type: 'raster',
      tiles: [`https://api.tomtom.com/traffic/map/4/tile/flow/relative/{z}/{x}/{y}.png?key=${getTomTomKey()}&tileSize=256`],
      tileSize: 256,
      maxzoom: 18,
    });
    const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol');
    map.addLayer({ id: 'traffic-flow-layer', type: 'raster', source: 'traffic-flow', paint: { 'raster-opacity': 0.85 } }, firstSymbol?.id);
  }
  if (map.getLayer('traffic-flow-layer')) {
    // Uydu katmanı sonradan eklenince trafiğin üstüne çıkıp onu örtüyordu: trafik her zaman uydunun üstünde, etiketlerin altında tutulur.
    try { map.moveLayer('traffic-flow-layer', map.getStyle().layers.find((l) => l.type === 'symbol')?.id); } catch { /* önemsiz */ }
    map.setPaintProperty('traffic-flow-layer', 'raster-opacity', S.satellite ? 1 : 0.85);
    map.setLayoutProperty('traffic-flow-layer', 'visibility', allRoads ? 'visible' : 'none');
  }
  el('ndv-traffic-btn')?.classList.toggle('active', S.trafficOn);
}

function toggleTraffic() {
  if (!hasTomTom()) { banner('Trafik için Ayarlar > Uygulama bölümünden TomTom anahtarı girmelisin.', 5000); return; }
  S.trafficOn = !S.trafficOn;
  try { localStorage.setItem('sda.nav.traffic', S.trafficOn ? '1' : '0'); } catch { /* önemsiz */ }
  applyTraffic();
  updateRouteLine();
  void refreshRouteTraffic();
  banner(S.trafficOn ? `${S.coords.length ? 'Rotanın trafiği' : 'Trafik yoğunluğu'} açıldı (yeşil akıcı, kırmızı yoğun).` : 'Trafik yoğunluğu kapatıldı.', 3000);
}

function toggleSatellite() {
  S.satellite = !S.satellite;
  try { localStorage.setItem('sda.nav.sat', S.satellite ? '1' : '0'); } catch { /* önemsiz */ }
  applyMapType();
}

function initMap(lat, lon) {
  if (S.map) return;
  const container = el('ndv-map');
  if (!container) return;

  // Kaynak: Google (anahtar + Map Tiles API) > TomTom > OpenStreetMap; 🗺 ile seçilen öncelikli.
  const wanted = getPreferredMapBase();
  let style = styleForBase(wanted);
  S.baseMap = wanted;
  // İnternet yokken indirilmiş bölgeler beklemeden gösterilir.
  if (!navigator.onLine) { style = OFFLINE_STYLE_URL; S.baseMap = 'osm'; S.styleFailedOver = true; S.offlineMap = true; }
  if (!style) {
    // Google oturumu cihazda yok: harita bekletilmeden yedek kaynakla açılır, oturum gelince Google'a geçilir.
    S.baseMap = nextMapBase('google');
    style = styleForBase(S.baseMap);
    void ensureGoogleTileSession().then((session) => { if (session && getPreferredMapBase() === 'google' && S.baseMap !== 'google') setBaseMap('google'); });
  }
  maplibregl.addProtocol(OFFLINE_PROTOCOL, loadOffline);
  maplibregl.addProtocol(SATELLITE_PROTOCOL, loadSatelliteTile);
  S.map = new maplibregl.Map({
    container,
    style,
    // Google karo istekleri sayılır: aylık ücretsiz sınıra yaklaşınca harita kendiliğinden yedek kaynağa geçer.
    transformRequest: (url, resourceType) => {
      if (resourceType === 'Tile' && isGoogleTileUrl(url) && !noteGoogleTileRequest()) scheduleGoogleFallback('aylık ücretsiz sınır doldu');
      return { url };
    },
    center: [lon, lat],
    zoom: 16,
    pitch: 0,
    maxPitch: 70,
    attributionControl: false,
    fadeDuration: 0,
    dragRotate: true,
    pitchWithRotate: false,
  });
  S.map.touchZoomRotate.enableRotation();
  // Kaynak bilgisi solda (i) düğmesinde durur; açık başlayıp haritayı ve düğmeleri örtmesin.
  S.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
  S.map.once('idle', () => {
    const attribution = container.querySelector('.maplibregl-ctrl-attrib');
    attribution?.classList.remove('maplibregl-compact-show');
    attribution?.removeAttribute('open');
  });
  // Kitaplık, harita "duruyor" sanırsa uydu/karo görüntüsünü tam piksele yuvarlar. Takip kamerası her karede jumpTo ile
  // sürüldüğünden hep duruyor sayılıyordu: görüntü, yuvarlanmayan yol ve rotaya göre titriyordu.
  S.userMoving = S.map.isMoving.bind(S.map);
  S.map.isMoving = () => S.cameraDriven || S.userMoving();

  S.carEl = carElement();
  S.carMarker = new maplibregl.Marker({ subpixelPositioning: true, element: S.carEl, rotationAlignment: 'viewport', pitchAlignment: 'viewport' }).setLngLat([lon, lat]).addTo(S.map);
  drawCar(true);
  S.map.on('move', () => drawCar());
  S.carPos = { lat, lon };

  const hideLoading = () => el('ndv-loading')?.classList.add('hidden');
  S.map.on('load', () => { S.ready = true; addRouteLayers(); applyMapType(); hideLoading(); refreshFavorites(); });
  S.map.on('style.load', () => { forgetDayColors(S.map); S.poiFilters = null; S.satHidden.clear(); hideEditedFuelIcons(); addRouteLayers(); applyMapType(); restoreOverlays(); });
  S.map.on('error', (event) => {
    const status = event?.error?.status;
    if (event?.sourceId === 'gmap') { onGoogleTileError(status); return; }
    // Stil yüklenemediyse (ağ/sunucu) basit OSM karolarına geç; harita boş kalmasın.
    if (!S.ready && !S.styleFailedOver && Date.now() - (S.failoverAt || 0) > 4000 && (status === undefined || status >= 400)) failOverToRaster('stil hatası');
  });
  S.map.on('sourcedata', (event) => { if (event.sourceId === 'gmap' && event.tile) S.gmapOkAt = Date.now(); });
  setTimeout(() => { if (!S.ready && !S.styleFailedOver) failOverToRaster('stil zaman aşımı'); }, STYLE_TIMEOUT_MS);

  // Parmak haritaya değdiği an kamera motoru durur (sürükleme eşiği aşılmadan jumpTo ile kavga etmesin).
  const touchDown = () => { S.touchHold = true; clearTimeout(S.refollowTimer); };
  const touchUp = () => { S.touchHold = false; };
  container.addEventListener('pointerdown', touchDown, { passive: true });
  container.addEventListener('touchstart', touchDown, { passive: true });
  ['pointerup', 'pointercancel', 'touchend', 'touchcancel'].forEach((n) => container.addEventListener(n, touchUp, { passive: true }));
  const userMoved = () => {
    if (S.follow) setFollow(false); // kullanıcı kaydırdı/yakınlaştırdı
    clearTimeout(S.refollowTimer);
    // Navigasyonda parmağı çekince 10 sn sonra araca geri döner (◎ ile hemen de dönülür).
    if (S.navActive) S.refollowTimer = setTimeout(() => { if (S.navActive && !S.touchHold) setFollow(true); }, 10000);
  };
  S.map.on('movestart', (event) => { if (event.originalEvent) userMoved(); });
  S.map.on('dragstart', userMoved);
  S.map.on('click', onMapClick);
  S.map.on('zoomend', refreshSignVisibility);

  S.resizeObs?.disconnect();
  S.resizeObs = new ResizeObserver(() => S.map?.resize());
  S.resizeObs.observe(container);
  [100, 400, 900].forEach((t) => setTimeout(() => S.map?.resize(), t));
}

/** Stil değişince (TomTom <-> OSM) kaybolan rota katmanı verilerini yeniden yükler. */
function restoreOverlays() {
  if (!S.coords?.length) return;
  updateRouteLine();
  S.map?.getSource('alt-routes')?.setData({ type: 'FeatureCollection', features: (S.alts ?? []).filter((_, i) => i !== S.altIdx).map((r) => lineData(r.coordinates)) });
}

/** Haritayı verilen kaynağa geçirir (Google için oturum gerekirse önce açılır). */
async function setBaseMap(base) {
  if (!S.map) return;
  let style = styleForBase(base);
  if (!style && base === 'google') {
    const session = await ensureGoogleTileSession();
    style = session ? googleRasterStyle(session) : null;
    if (!style) { banner('Google haritası açılamadı (Google Cloud\'da Map Tiles API etkin mi?). Yedek harita kullanılıyor.', 6000); base = nextMapBase('google'); style = styleForBase(base); }
  }
  S.baseMap = base;
  S.offlineMap = false;
  S.styleFailedOver = false;
  S.ttRasterTried = false;
  S.gmapErrors = 0;
  S.gmapOkAt = 0;
  S.gmapRenewed = false;
  S.map.setStyle(style, { diff: false }); // diff:false: aksi halde nesne-stil geçişlerinde style.load tetiklenmez, uydu/rota katmanları silinip geri gelmezdi
  el('ndv-base-btn')?.classList.toggle('active', base !== 'osm');
}

/** İnternet kesilince indirilmiş bölgenin haritasına geçer, gelince (10 sn sürerse) seçili kaynağa döner. */
function watchConnection() {
  void listRegions(); // isDownloadedAt için
  let timer = 0;
  window.addEventListener('offline', () => {
    clearTimeout(timer);
    if (!S.map || S.offlineMap || !S.carPos || !isDownloadedAt(S.carPos.lat, S.carPos.lon)) return;
    S.offlineMap = true;
    S.map.setStyle(OFFLINE_STYLE_URL, { diff: false });
    banner('İnternet yok: indirilmiş harita gösteriliyor.', 4000);
  });
  window.addEventListener('online', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (S.offlineMap && navigator.onLine) void setBaseMap(getPreferredMapBase()); }, 10000);
  });
}

/** 🗺: kullanılabilir kaynaklar arasında sırayla geçer (Google > TomTom > OpenStreetMap); seçim hatırlanır. */
function toggleBaseMap() {
  if (!S.map) return;
  const available = MAP_BASES.filter(isMapBaseAvailable);
  if (available.length < 2) { banner('Başka harita kaynağı için Ayarlar > Uygulama bölümünden Google ya da TomTom anahtarı girmelisin.', 5000); return; }
  const next = available[(available.indexOf(S.baseMap) + 1) % available.length];
  try { localStorage.setItem(MAP_BASE_PREF_KEY, next); } catch { /* önemsiz */ }
  void setBaseMap(next);
  banner(`Harita: ${MAP_BASE_LABELS[next]}`, 3000);
}

/** Google karo hatası: oturum süresi dolduysa (401/403) bir kez yenilenir; art arda hata sürerse yedek kaynağa geçilir. */
function onGoogleTileError(status) {
  if (S.baseMap !== 'google') return;
  S.gmapErrors = (S.gmapErrors || 0) + 1;
  if ((status === 401 || status === 403) && !S.gmapRenewed) {
    S.gmapRenewed = true;
    void ensureGoogleTileSession({ force: true }).then((session) => {
      if (session && S.baseMap === 'google') { S.gmapErrors = 0; S.map?.setStyle(googleRasterStyle(session), { diff: false }); } else scheduleGoogleFallback('oturum yenilenemedi');
    });
    return;
  }
  if (S.gmapErrors >= 6 && Date.now() - (S.gmapOkAt || 0) > 20000) scheduleGoogleFallback('karolar yüklenemiyor');
}

/** Google haritasından yedek kaynağa (TomTom/OSM) geçer; kullanıcının seçimi korunur (sonraki açılışta yine denenir). */
function scheduleGoogleFallback(reason) {
  if (S.baseMap !== 'google' || S.gmapFallbackPending) return;
  S.gmapFallbackPending = true;
  setTimeout(() => {
    S.gmapFallbackPending = false;
    if (S.baseMap !== 'google') return;
    logWarn('navigation', `Google haritası bırakıldı (${reason}); yedek kaynağa geçiliyor`);
    void setBaseMap(nextMapBase('google'));
  }, 0);
}

function failOverToRaster(reason) {
  if (S.baseMap === 'tomtom' && !S.ready) {
    // TomTom stili açılamadı: önce OpenStreetMap vektör haritasına dön, o da olmazsa karo haritasına.
    if (!S.ttRasterTried) {
      S.ttRasterTried = true;
      logWarn('navigation', `TomTom vektör haritası açılamadı (${reason}); TomTom karo haritası deneniyor`);
      S.failoverAt = Date.now();
      try { S.map.setStyle(tomtomRasterStyle(), { diff: false }); } catch (error) { logWarn('navigation', 'TomTom karo stili ayarlanamadı', error); }
      S.map.once('idle', () => { if (!S.ready && S.baseMap === 'tomtom') { S.ready = true; addRouteLayers(); restoreOverlays(); el('ndv-loading')?.classList.add('hidden'); } });
      setTimeout(() => { if (!S.ready && !S.styleFailedOver) failOverToRaster('karo zaman aşımı'); }, STYLE_TIMEOUT_MS);
      return;
    }
    logWarn('navigation', `TomTom haritası açılamadı (${reason}); OpenStreetMap'e geçiliyor`);
    S.baseMap = 'osm';
    S.failoverAt = Date.now();
    try { S.map.setStyle(STYLE_URL, { diff: false }); } catch (error) { logWarn('navigation', 'OSM stili ayarlanamadı', error); }
    setTimeout(() => { if (!S.ready && !S.styleFailedOver) failOverToRaster('stil zaman aşımı'); }, STYLE_TIMEOUT_MS);
    return;
  }
  if (!S.map || S.styleFailedOver) return;
  S.styleFailedOver = true;
  S.baseMap = 'osm';
  logWarn('navigation', `Harita açılamadı (${reason}); OSM karolarına geçiliyor`);
  setText('ndv-loading-text', 'Yedek harita yükleniyor…');
  S.offlineMap = isDownloadedAt(S.carPos.lat, S.carPos.lon);
  try { S.map.setStyle(S.offlineMap ? OFFLINE_STYLE_URL : RASTER_STYLE, { diff: false }); } catch (error) { logWarn('navigation', 'Yedek stil ayarlanamadı', error); }
  S.map.once('idle', () => { S.ready = true; addRouteLayers(); el('ndv-loading')?.classList.add('hidden'); });
  setTimeout(() => el('ndv-loading')?.classList.add('hidden'), 6000);
}

function setFollow(value) {
  S.follow = value;
  el('ndv-follow-btn')?.classList.toggle('active', value);
  if (value) moveCamera();
}

async function onMapClick(event) {
  if (!S.pendingFavorite) {
    if (S.addMode) { showAddStation(event.lngLat.lat, event.lngLat.lng); return; }
    // Araç giderken harita parmağın altında kayar ve dokunuş işaretçiyi kaçırabilir: yakındaki istasyon esas alınır.
    const station = S.fuelOn ? stationNearTap(event.point) : null;
    if (station) { openStationCard(station); return; }
    if (S.navActive) return; // sürüşte boş yere dokunmak bir şey açmaz
    // Bir etikete (mekân adı) dokunulduysa onun adı ve konumu alınır
    let hit = null;
    try {
      const { x, y } = event.point;
      const layers = S.map.getStyle().layers.filter((l) => l.type === 'symbol').map((l) => l.id);
      const feats = S.map.queryRenderedFeatures([[x - 18, y - 18], [x + 18, y + 18]], { layers });
      const fuelFeat = feats.find((f) => (f.properties?.class === 'fuel' || f.properties?.subclass === 'fuel') && f.geometry?.type === 'Point');
      if (fuelFeat) { const [fl, fa] = fuelFeat.geometry.coordinates; void openFuelAt(fa, fl, fuelFeat.properties['name:tr'] || fuelFeat.properties.name || ''); return; }
      hit = feats.find((f) => (f.properties?.['name:tr'] || f.properties?.name) && f.geometry?.type === 'Point') || null;
    } catch { /* etiket bulunamadı: düz nokta */ }
    if (hit) {
      const [flon, flat] = hit.geometry.coordinates;
      void dropPin(flat, flon, hit.properties['name:tr'] || hit.properties.name);
    } else void dropPin(event.lngLat.lat, event.lngLat.lng);
    return;
  }
  const id = S.pendingFavorite;
  const label = S.pendingFavoriteLabel || (id === 'home' ? 'Ev' : 'İş');
  S.pendingFavoriteLabel = null;
  S.pendingFavorite = null;
  setFollow(false);
  try {
    await setFavoriteLocation({ id, label, lat: event.lngLat.lat, lon: event.lngLat.lng });
    msg(`${label} konumu seçtiğiniz noktaya kaydedildi.`);
  } catch {
    msg(`${label} konumu kaydedilemedi.`);
  }
}

/* ------------------------------------------------ benzinlikler + fiyatlar */

const fmtPrice = (v) => (Number.isFinite(v) ? `${v.toFixed(2).replace('.', ',')}` : '–');

function clearFuelMarkers() {
  (S.fuelMarkers || []).forEach((m) => m.remove());
  S.fuelMarkers = [];
}

/** İstasyon verisi: önce Yakıt önbelleği; boşsa canlı arama (25 km) + il/ilçe fiyatları. */
async function loadFuelData() {
  const cache = getFuelStationCache();
  if ((cache.stations ?? []).length) { S.fuelData = { stations: cache.stations, prices: cache.prices ?? [], location: cache.location ?? null }; return; }
  const pos = S.lastPos || getLastPosition();
  if (!pos) return;
  void forceRefreshFuelStationCache();
  try {
    const stations = await findNearbyPoi('fuel', pos.latitude, pos.longitude, 25000, { raw: true });
    const loc = await reverseGeocodeIlIlce(pos.latitude, pos.longitude).catch(() => null);
    const prices = loc ? await getFuelPrices(loc.il, loc.ilce, pos.longitude).catch(() => []) : [];
    S.fuelData = { stations, prices, location: loc };
  } catch (error) { logWarn('navigation', 'Benzinlikler alınamadı', error); }
}

/** Gösterilecek istasyonlar: önbellek, o boşsa canlı aramanın sonucu; kullanıcının düzenlemeleri uygulanmış hâlde. */
function currentStations() {
  const cached = getFuelStationCache().stations ?? [];
  if (cached.length) return cached;
  const pos = S.lastPos || getLastPosition();
  return pos ? applyStationEdits(S.fuelData?.stations ?? [], pos.latitude, pos.longitude, 25) : [];
}

/** Marka renkli/logolu iğne işaretçiler (Harita sekmesiyle aynı görünüm) + üstünde benzin/LPG fiyatı. */
function renderFuelMarkers() {
  clearFuelMarkers();
  if (!S.fuelOn || !S.map) return;
  const cache = getFuelStationCache();
  const data = { stations: currentStations(), prices: ((cache.stations ?? []).length ? cache.prices : S.fuelData?.prices) ?? [] };
  const { prices } = data;
  const stations = data.stations
    .slice().sort((a, b) => (a.distanceKm ?? 0) - (b.distanceKm ?? 0)).slice(0, 60);
  stations.forEach((st) => {
    const brand = resolveStationBrand(st, prices);
    const eff = effectiveStationPrice(st, brand || null, prices);
    const price = eff.hasAny ? eff : null;
    const lpg = eff.lpg;
    const node = document.createElement('div');
    // DİKKAT: kök öğeye position verilmez; MapLibre işaretçiyi position:absolute + transform ile coğrafi konuma sabitler.
    node.style.cssText = 'width:30px;height:38px;cursor:pointer';
    const label = price?.benzin || lpg
      ? `<div class="ndv-fuel-price"${eff.manual ? ' style="border-color:#16a34a"' : ''}>${eff.manual ? '✎ ' : eff.approx ? '≈' : ''}${price?.benzin ? fmtPrice(price.benzin) : '–'}${lpg ? `<span>LPG ${fmtPrice(lpg)}</span>` : ''}</div>` : '';
    node.innerHTML = `${label}<div style="position:absolute;left:0;top:0">${brandMarkerMarkup(brand)}</div>`;
    node.onclick = (e) => { e.stopPropagation(); S.markerTapAt = Date.now(); showFuelCard(st, price, brand); };
    S.fuelMarkers.push(new maplibregl.Marker({ subpixelPositioning: true, element: node, anchor: 'bottom' }).setLngLat([st.lon, st.lat]).addTo(S.map));
  });
  // Uzaklaşınca fiyat etiketleri üst üste binip okunmaz olur: yakınlaşınca gösterilir.
  if (!S.fuelZoomBound) {
    S.fuelZoomBound = true;
    const sync = () => el('ndv-map-wrap')?.classList.toggle('ndv-zoom-far', (S.map?.getZoom() ?? 15) < 13.5);
    S.map.on('zoom', sync);
    sync();
  }
  const note = el('ndv-msg');
  if (note && data.stations.length === 0) note.textContent = 'İstasyon verisi yükleniyor…';
}

function toggleFuel() {
  S.fuelOn = !S.fuelOn;
  el('ndv-fuel-btn')?.classList.toggle('active', S.fuelOn);
  show('ndv-add-station-btn', S.fuelOn ? 'block' : 'none');
  if (S.addMode) setAddMode(false);
  if (S.fuelOn) {
    msg('Benzinlikler yükleniyor…');
    renderFuelMarkers();
    void loadFuelData().then(() => { if (S.fuelOn) { renderFuelMarkers(); msg('Benzinlikler gösteriliyor.'); } });
  } else { clearFuelMarkers(); closePin(); }
}

/**
 * Haritanın kendi (vektör karodaki) benzinlik simgeleri değiştirilemez: kullanıcının kaldırdığı ya da
 * düzelttiği istasyonların noktasındaki simgeler süzgeçle gizlenir, eski ad/simge görünmeye devam etmez.
 */
function hideEditedFuelIcons() {
  const map = S.map;
  if (!map?.getStyle?.()) return;
  const points = getEditedStationPoints();
  for (const layer of map.getStyle().layers) {
    if (layer['source-layer'] !== 'poi' || layer.id === 'poi_transit') continue;
    const base = (S.poiFilters ??= new Map()).get(layer.id) ?? layer.filter ?? null;
    S.poiFilters.set(layer.id, base);
    const keep = ['any', ['!=', ['get', 'class'], 'fuel'], ['all', ...points.map((p) => ['>', ['distance', { type: 'Point', coordinates: [p.lon, p.lat] }], p.radiusM])]];
    try { map.setFilter(layer.id, points.length ? (base ? ['all', base, keep] : keep) : base); } catch (error) { logWarn('navigation', 'Harita simgeleri süzülemedi', error); }
  }
}

/** Kartta marka seçtirir: rozetli büyük düğmeler + listede olmayan marka için yazı kutusu. */
function showBrandPicker(title, current, onPick) {
  const card = el('ndv-pin-card');
  if (!card) return;
  const brands = stationBrandOptions(fuelContext().prices);
  card.innerHTML = `<div class="ndv-pin-row" style="flex-wrap:nowrap;align-items:center"><b style="flex:1;font-size:14px">${escapeHtml(title)}</b><button class="x" data-close="1" type="button" aria-label="Kapat">×</button></div>
    <div class="ndv-brands">${brands.map((b, i) => `<button type="button" data-brand="${i}"${b === current ? ' class="on"' : ''}>${brandBadgeMarkup(b, { size: 26 })}<span>${escapeHtml(b)}</span></button>`).join('')}</div>
    <div class="ndv-pin-row" style="flex-wrap:nowrap"><input id="ndv-brand-custom" type="text" placeholder="Listede yoksa markayı yaz" aria-label="Marka adı"><button class="go" data-custom="1" type="button" style="flex:0 0 84px">Kaydet</button></div>`;
  show('ndv-pin-card', 'flex');
  card.onclick = (e) => {
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    if (btn.dataset.close) { closePin(); return; }
    const brand = btn.dataset.custom ? el('ndv-brand-custom')?.value.replace(/[<>"'&]/g, '').trim().slice(0, 40) : brands[Number(btn.dataset.brand)];
    if (brand) void onPick(brand);
  };
}

/** İstasyon ekleme kipi: yalnızca bu açıkken haritaya dokunmak istasyon ekler; bir istasyon eklenince kapanır. */
function setAddMode(on) {
  S.addMode = on;
  const button = el('ndv-add-station-btn');
  button?.classList.toggle('active', on);
  button?.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (on) { closePin(); banner('Haritada istasyonun yerine dokun.', 0); } else hideBanner();
}

/** Haritada olmayan istasyonu dokunulan noktaya ekler. */
function showAddStation(lat, lon) {
  showBrandPicker('Buraya istasyon ekle: markası?', null, async (brand) => {
    await addStation({ lat, lon, brand });
    closePin();
    setAddMode(false);
    banner(`${brand} istasyonu eklendi.`, 3000);
  });
}

/** İstasyonu kaldırır; yanlış dokunuş için 10 sn "Geri al" sunar. */
async function removeStationWithUndo(st, name) {
  const undo = await removeStation(st);
  const card = el('ndv-pin-card');
  if (!card) return;
  const seq = (S.pinSeq = (S.pinSeq || 0) + 1);
  card.innerHTML = `<b style="font-size:14px">${escapeHtml(name)} kaldırıldı</b><div class="ndv-pin-row"><button class="go" data-undo="1" type="button">Geri al</button><button class="x" data-close="1" type="button" aria-label="Kapat">×</button></div>`;
  show('ndv-pin-card', 'flex');
  card.onclick = async (e) => {
    if (e.target?.dataset?.undo) { await undo(); closePin(); }
    else if (e.target?.dataset?.close) closePin();
  };
  setTimeout(() => { if (seq === S.pinSeq && card.querySelector('[data-undo]')) closePin(); }, 10000);
}

function fuelContext() {
  const cache = getFuelStationCache();
  return {
    prices: (cache.prices?.length ? cache.prices : S.fuelData?.prices) ?? [],
    location: cache.location ?? S.fuelData?.location ?? null,
    stations: currentStations(),
  };
}

/** Haritadaki yerel benzinlik simgesine dokunuldu: en yakın istasyonu bulup fiyat/ayrıntı kartını açar. */
async function openFuelAt(lat, lon, name) {
  if (!fuelContext().stations.length) { banner('Benzinlik verisi yükleniyor…', 0); await loadFuelData(); hideBanner(); }
  const { stations } = fuelContext();
  let best = null;
  let bestD = 90;
  stations.forEach((st) => { const d = haversineM(lat, lon, st.lat, st.lon); if (d < bestD) { bestD = d; best = st; } });
  if (!best) { void dropPin(lat, lon, name || 'Benzinlik'); return; }
  openStationCard(best);
}

function openStationCard(st) {
  const { prices } = fuelContext();
  const brand = resolveStationBrand(st, prices);
  showFuelCard(st, brand ? matchStationByName(prices, brand) : null, brand);
}

/** Dokunulan noktaya ekranda en yakın istasyon işaretçisi (iğnenin gövdesine göre, 52 piksel içinde). */
function stationNearTap(point) {
  let best = null;
  let bestD = 52;
  for (const st of currentStations()) {
    const p = S.map.project([st.lon, st.lat]);
    const d = Math.hypot(p.x - point.x, p.y - 19 - point.y);
    if (d < bestD) { bestD = d; best = st; }
  }
  return best;
}

function showFuelCard(st, price, resolvedBrand = '') {
  const card = el('ndv-pin-card');
  if (!card) return;
  const name = st.name || st.brand || 'Benzinlik';
  const brand = resolvedBrand || price?.dagitici || st.brand || '';
  const eff = effectiveStationPrice(st, brand || null, (getFuelStationCache().prices?.length ? getFuelStationCache().prices : S.fuelData?.prices) ?? []);
  const row = (label, v) => `<div style="flex:1;text-align:center;background:#1b212c;border-radius:9px;padding:6px 2px"><small>${label}</small><div style="font-size:15px;font-weight:900">${fmtPrice(v)}</div></div>`;
  card.innerHTML = `<b style="font-size:14px">${escapeHtml(name)}</b><small>${escapeHtml([brand, st.distanceKm != null ? formatKm(st.distanceKm) : ''].filter(Boolean).join(' · '))}</small>
    ${eff.hasAny ? `<div class="ndv-pin-row">${row('Benzin', eff.benzin)}${row('Motorin', eff.motorin)}${row('LPG', eff.lpg)}</div><small>${eff.manual ? '✎ Elle girdiğin fiyat.' : eff.approx ? brand ? 'Bu markanın ilçe fiyatı listede yok: ilçedeki ortalama fiyat.' : 'Markası bilinmiyor: ilçedeki ortalama fiyat. "⛽ Marka seç" ile markasını seçersen kendi fiyatı görünür.' : `Fiyat, markanın il/ilçe liste fiyatıdır${eff.tarih ? ` · ${escapeHtml(eff.tarih)}` : ''}; istasyonda küçük fark olabilir. Yanlışsa ✎ ile düzelt.`}</small>` : '<small>Bu istasyon için fiyat bulunamadı. ✎ ile kendin girebilirsin.</small>'}
    <div class="ndv-pin-row"><button class="go" data-pin="route" type="button">Rota</button><button data-pin="stop" type="button">＋ Durak</button><button data-pin="detail" type="button">✎ Fiyat / Detay</button><button data-pin="fav" type="button">★ Favori</button><button data-pin="brand" type="button">${brand ? '⛽ Marka yanlış' : '⛽ Marka seç'}</button><button data-pin="gone" type="button">🗑 İstasyon yok</button><button class="x" data-pin="close" type="button" aria-label="Kapat">×</button></div>`;
  show('ndv-pin-card', 'flex');
  card.onclick = async (e) => {
    const action = e.target?.dataset?.pin;
    if (action === 'close') closePin();
    else if (action === 'gone') await removeStationWithUndo(st, name);
    else if (action === 'brand') {
      showBrandPicker('Doğru markayı seç', brand, async (picked) => { await assignBrand(st, picked); closePin(); banner(`Marka ${picked} olarak kaydedildi.`, 3000); });
    }
    else if (action === 'stop') { addStop({ lat: st.lat, lon: st.lon, title: name }); closePin(); }
    else if (action === 'detail') { const c = fuelContext(); openStationModal({ poi: st, prices: c.prices, location: c.location, onSaved: () => { if (S.fuelOn) renderFuelMarkers(); closePin(); } }); }
    else if (action === 'route') { closePin(); await routeTo({ lat: st.lat, lon: st.lon, label: name }); }
    else if (action === 'fav') { await setFavoriteLocation({ id: `fav-${Date.now()}`, label: name, lat: st.lat, lon: st.lon }); msg(`${name} favorilere eklendi.`); closePin(); }
  };
}

/* ------------------------------------------------ haritadan nokta seçme + favoriler */

function closePin() {
  S.pinMarker?.remove();
  S.pinMarker = null;
  show('ndv-pin-card', 'none');
}

/** Dokunulan noktaya işaret koyar; ad (adres), rota ve favori düğmelerini gösteren kart açar. */
async function dropPin(lat, lon, knownName = '') {
  if (!S.map) return;
  S.pinMarker?.remove();
  const node = document.createElement('div');
  node.textContent = '📍';
  node.style.cssText = 'font-size:30px;line-height:30px;filter:drop-shadow(0 2px 3px #0008)';
  S.pinMarker = new maplibregl.Marker({ subpixelPositioning: true, element: node, anchor: 'bottom' }).setLngLat([lon, lat]).addTo(S.map);
  const card = el('ndv-pin-card');
  if (!card) return;
  const seq = (S.pinSeq = (S.pinSeq || 0) + 1);
  const removed = getRemovedStationNear(lat, lon);
  card.innerHTML = `<input id="ndv-pin-name" type="text" value="${escapeHtml(knownName || 'Seçilen nokta')}" aria-label="Yer adı"><small id="ndv-pin-addr">Adres aranıyor…</small>
    <div class="ndv-pin-row"><button class="go" data-pin="route" type="button">Rota</button><button data-pin="stop" type="button">＋ Durak</button><button data-pin="via" type="button">↪ Üzerinden geç</button><button data-pin="fav" type="button">★ Favori</button><button data-pin="home" type="button">⌂ Ev</button><button data-pin="work" type="button">▣ İş</button>${removed ? '<button data-pin="restore" type="button">↺ Kaldırılan istasyonu geri getir</button>' : ''}<button class="x" data-pin="close" type="button" aria-label="Kapat">×</button></div>`;
  show('ndv-pin-card', 'flex');
  card.onclick = async (e) => {
    const action = e.target?.dataset?.pin;
    if (!action) return;
    const name = el('ndv-pin-name')?.value.trim() || 'Seçilen nokta';
    if (action === 'close') { closePin(); return; }
    if (action === 'restore') { closePin(); await restoreStation(removed); banner('İstasyon geri getirildi.', 3000); return; }
    if (action === 'route') { closePin(); await routeTo({ lat, lon, label: name }); return; }
    if (action === 'stop') { addStop({ lat, lon, title: name }); closePin(); return; }
    if (action === 'via') { addStop({ lat, lon, title: name }, true); closePin(); return; }
    const id = action === 'fav' ? `fav-${Date.now()}` : action;
    const label = action === 'home' ? 'Ev' : action === 'work' ? 'İş' : name;
    await setFavoriteLocation({ id, label, lat, lon });
    msg(`${label} kaydedildi.`);
    closePin();
  };
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&accept-language=tr&lat=${lat}&lon=${lon}`, { signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    if (seq !== S.pinSeq) return;
    const a = j.address || {};
    const road = [a.road, a.house_number].filter(Boolean).join(' ');
    const name = j.name || road || a.neighbourhood || a.suburb || 'Seçilen nokta';
    const area = [a.neighbourhood || a.suburb, a.town || a.city_district || a.county, a.city || a.province].filter(Boolean).join(', ');
    if (el('ndv-pin-name') && !knownName) el('ndv-pin-name').value = name;
    if (el('ndv-pin-addr')) el('ndv-pin-addr').textContent = [road && road !== name ? road : '', area].filter(Boolean).join(' · ') || 'Adres bulunamadı';
  } catch {
    if (seq === S.pinSeq && el('ndv-pin-addr')) el('ndv-pin-addr').textContent = 'Adres alınamadı; adı elle yazabilirsin.';
  }
}

/* --------------------------------------------------- araç ve kamera animasyonu */

/** Hız → yakınlık. Aralar doğrusal: basamaklı olunca hız sınırda oynadıkça harita yaklaşıp uzaklaşıyordu. */
const ZOOM_BY_SPEED = [[10, 18.3], [30, 18], [55, 17.6], [85, 17.1], [115, 16.6], [135, 16.3]];

function targetZoom(speedKmh, distToTurnM) {
  let zoom = ZOOM_BY_SPEED[0][1];
  for (let i = 1; i < ZOOM_BY_SPEED.length; i += 1) {
    const [[s0, z0], [s1, z1]] = [ZOOM_BY_SPEED[i - 1], ZOOM_BY_SPEED[i]];
    zoom += (z1 - z0) * Math.min(1, Math.max(0, (speedKmh - s0) / (s1 - s0)));
  }
  if (S.mini) zoom -= 0.9; // küçük pencerede yolun ilerisi de görünsün
  if (S.navActive && distToTurnM !== null && distToTurnM < 250) zoom += 0.4;
  return zoom;
}

/** Kamerayı hemen konuma çek (takip yeniden açıldı / rota başladı): sonraki karede uygulanır. */
function moveCamera() {
  S.camLast = null;
  S.camZoom = null;
  S.camPitch = null;
}

/** Rota üzerinde başlangıçtan `meters` metre ilerideki nokta ve o noktadaki yön. */
function pointAlongRoute(meters) {
  const n = S.coords.length;
  if (n < 2) return null;
  const d = Math.max(0, Math.min(S.total, meters));
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (S.cum[mid] <= d) lo = mid; else hi = mid;
  }
  const seg = S.cum[hi] - S.cum[lo] || 1;
  const t = Math.max(0, Math.min(1, (d - S.cum[lo]) / seg));
  const a = S.coords[lo];
  const b = S.coords[hi];
  return { lat: a[0] + (b[0] - a[0]) * t, lon: a[1] + (b[1] - a[1]) * t, bearing: bearingDeg(a[0], a[1], b[0], b[1]) };
}

/** Yeni GPS/OBD verisi: sürekli çalışan çizim döngüsü bundan sonraki hareketi tahmin eder. */
function registerFix(pos) {
  const snapped = S.navActive && S.snap && S.snap.dist <= SNAP_METERS && S.coords.length > 1;
  S.fix = {
    lat: snapped ? S.snap.lat : pos.latitude,
    lon: snapped ? S.snap.lon : pos.longitude,
    along: snapped ? S.snap.along : 0,
    snapped,
    speedMs: (pos.speedKmh || 0) / 3.6,
    at: pos.fixTime ?? Date.now(), // konumun gerçekten ölçüldüğü an: teslim gecikmesi ileri tahminle telafi edilir
  };
  if (!S.engineRaf) S.engineRaf = requestAnimationFrame(engineFrame);
}

/** Yeni konum gelince tahminle arasındaki fark bu sürede (sn) eritilir. */
const CORRECTION_S = 1;

/**
 * Tek çizim döngüsü: araç, konumlar ARASINDA hız ve yöne göre ileri tahmin edilerek her karede kayar (rotadaysa rota
 * boyunca). Yeni konum tahminden saparsa fark bir anda değil, akarken eritilir; araç saniyede bir öne arkaya sıçramaz.
 * Kamera, araç ve tabelalar AYNI karede çizilir.
 */
function engineFrame(now) {
  S.engineRaf = requestAnimationFrame(engineFrame);
  const map = S.map;
  const f = S.fix;
  const container = el('ndv-map');
  if (!map || !f || !S.carPos || !container || container.offsetParent === null) { S.engineLast = now; S.cameraDriven = false; return; }
  if (now - S.engineLast < 12) return; // 90/120 Hz ekranda gereksiz çizim yapılmaz
  const dt = Math.min(0.25, Math.max(0.001, (now - (S.engineLast || now)) / 1000));
  S.engineLast = now;

  // 1) Tahmin: son konum + hız x geçen süre.
  const adv = f.speedMs * Math.min(3.5, Math.max(0, (Date.now() - f.at) / 1000));
  let tLat;
  let tLon;
  let heading = S.heading;
  if (f.snapped && S.coords.length > 1) {
    const p = pointAlongRoute(f.along + adv);
    tLat = p.lat;
    tLon = p.lon;
    // Yön de her karede rotadan okunur: virajda saniyede bir değil, sürekli döner.
    if (f.speedMs > 0.3) heading = routeHeading(f.along + adv, f.speedMs) ?? heading;
  } else {
    const rad = (S.heading * Math.PI) / 180;
    tLat = f.lat + (adv * Math.cos(rad)) / 110540;
    tLon = f.lon + (adv * Math.sin(rad)) / (111320 * Math.cos((f.lat * Math.PI) / 180));
  }
  if (S.offsetFix !== f) {
    S.offsetFix = f;
    const far = dt > 0.2 || haversineM(S.carPos.lat, S.carPos.lon, tLat, tLon) > 120;
    // Fark, aracın eski hızıyla bu karede varacağı yere göre alınır; yoksa araç her konumda bir kare duraklardı.
    S.offset = far ? [0, 0] : [S.carPos.lat + S.carVel[0] * dt - tLat, S.carPos.lon + S.carVel[1] * dt - tLon];
  } else {
    const keep = Math.exp(-dt / CORRECTION_S);
    S.offset = [S.offset[0] * keep, S.offset[1] * keep];
  }
  const was = S.carPos;
  S.carPos = { lat: tLat + S.offset[0], lon: tLon + S.offset[1] };
  S.carVel = [(S.carPos.lat - was.lat) / dt, (S.carPos.lon - was.lon) / dt];

  // 2) Yön yumuşatma (en kısa yoldan dön).
  S.viewHeading = (S.viewHeading + shortestDelta(S.viewHeading, heading) * (1 - Math.exp(-dt / 0.35)) + 360) % 360;

  // 3) Takip kapalıysa ya da kullanıcı haritayı elle oynatıyorsa yalnızca araç ilerler.
  if (!S.follow || !S.ready || S.touchHold || S.userMoving()) {
    S.cameraDriven = false;
    S.carMarker?.setLngLat([S.carPos.lon, S.carPos.lat]);
    drawCar();
    return;
  }
  const speed = (S.lastPos?.speedKmh) || 0;
  const distToTurn = S.navActive && S.lastPos ? distanceToNextStep(S.lastPos) : null;
  const wantPitch = S.navActive || speed > 8 ? 63 : 50; // durağan takipte de eğik: 3D binalar görünür
  if (S.camZoom === null) S.camZoom = map.getZoom();
  if (S.camPitch === null) S.camPitch = map.getPitch();
  S.camZoom += (targetZoom(speed, distToTurn) - S.camZoom) * (1 - Math.exp(-dt / 1.4));
  S.camPitch += (wantPitch - S.camPitch) * (1 - Math.exp(-dt / 0.7));
  const height = container.clientHeight || 600;
  const top = Math.round(height * (window.matchMedia('(orientation: landscape)').matches ? 0.28 : 0.42));

  // Dururken aynı görüntü yeniden çizilmez (pil).
  const cam = [S.carPos.lat * 1e6, S.carPos.lon * 1e6, S.viewHeading * 50, S.camZoom * 1000, S.camPitch * 50, top, height, container.clientWidth];
  if (S.camLast && cam.every((v, i) => Math.abs(v - S.camLast[i]) < 0.5)) { S.cameraDriven = false; return; }
  S.camLast = cam;
  S.cameraDriven = true;
  S.carMarker?.setLngLat([S.carPos.lon, S.carPos.lat]);
  map.jumpTo({
    center: [S.carPos.lon, S.carPos.lat],
    bearing: S.viewHeading,
    zoom: S.camZoom,
    pitch: S.camPitch,
    padding: { top, bottom: 0, left: 0, right: 0 },
  });
  map.redraw(); // işaretçiler hemen, harita bir sonraki karede çiziliyordu: tabelalar yoldan ayrı oynuyordu
}

/** Rotada verilen noktadaki gidiş yönü; hıza göre biraz ileriye bakar. */
function routeHeading(along, speedMs) {
  const here = pointAlongRoute(along);
  const ahead = pointAlongRoute(along + Math.max(12, Math.min(40, speedMs * 1.2)));
  return here && ahead && (here.lat !== ahead.lat || here.lon !== ahead.lon) ? bearingDeg(here.lat, here.lon, ahead.lat, ahead.lon) : null;
}

/* --------------------------------------------------- yön (heading) */

function updateHeading(pos) {
  const speed = pos.speedKmh || 0;
  // Rotada (yapışık) giderken yön ROTANIN gidiş yönüdür: viraj girişini önceden gösterir, GPS gürültüsünden etkilenmez.
  if (S.navActive && S.snap && S.snap.dist <= SNAP_METERS && S.coords.length > 1 && speed > 1) {
    const heading = routeHeading(S.snap.along, speed / 3.6);
    if (heading !== null) {
      S.heading = heading;
      S.headingKnown = true;
      S.prevFix = pos;
      return;
    }
  }
  // Rota dışında: (1) son konumlardan hesaplanan hareket yönü; (2) GPS pusula yönü (0 değeri güvenilmez).
  let target = null;
  if (S.prevFix && speed > 3) {
    const moved = haversineM(S.prevFix.latitude, S.prevFix.longitude, pos.latitude, pos.longitude);
    if (moved > 5) target = bearingDeg(S.prevFix.latitude, S.prevFix.longitude, pos.latitude, pos.longitude);
  }
  if (target === null && speed > 6 && typeof pos.headingDeg === 'number' && !Number.isNaN(pos.headingDeg) && pos.headingDeg !== 0) {
    target = pos.headingDeg;
  }
  if (target !== null) {
    if (!S.headingKnown) { S.heading = target; S.viewHeading = target; S.headingKnown = true; }
    else S.heading = (S.heading + shortestDelta(S.heading, target) * 0.7 + 360) % 360;
  }
  if (!S.prevFix || haversineM(S.prevFix.latitude, S.prevFix.longitude, pos.latitude, pos.longitude) > 5) S.prevFix = pos;
}

/* ------------------------------------------------------------------ hız limiti */

function estimateLimitFromTiles(pos) {
  const map = S.map;
  if (!map || !S.ready || S.styleFailedOver || S.baseMap !== 'osm') return null;
  try {
    const p = map.project([pos.longitude, pos.latitude]);
    const box = [[p.x - 7, p.y - 7], [p.x + 7, p.y + 7]];
    const features = map.queryRenderedFeatures(box);
    const rank = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'];
    let roadClass = null;
    let urban = false;
    for (const f of features) {
      if (f.sourceLayer === 'transportation') {
        const cls = f.properties?.class;
        if (cls && (roadClass === null || rank.indexOf(cls) < rank.indexOf(roadClass))) roadClass = cls;
      } else if (f.sourceLayer === 'landuse' && ['residential', 'commercial', 'retail', 'industrial'].includes(f.properties?.class)) {
        urban = true;
      }
    }
    return roadClass ? defaultLimitForRoadClass(roadClass, urban) : null;
  } catch {
    return null;
  }
}

function updateLimit(pos) {
  const now = Date.now();
  if (now - S.lastLimitCheck < 700) return;
  S.lastLimitCheck = now;
  void preloadLimitsAround(pos.latitude, pos.longitude, S.headingKnown ? S.heading : null).then(() => {
    if (S.lastPos) drawSigns();
  });
  const heading = S.headingKnown ? S.heading : null;
  // Rotadaysa limit, yol üstündeki tabelalarla aynı hesaptan gelir (bkz. limitsAlongRoute). Rotadan sapılmışsa
  // (yeni rota beklenirken) eski rotanın limiti geçersizdir, bulunulan yola bakılır.
  const onRoute = S.navActive && S.snap && S.offHits === 0 && S.snap.dist <= 60;
  if (onRoute) refreshRouteLimits(); else void preloadRoads([[pos.latitude, pos.longitude]]);
  const found = onRoute ? S.routeLimits.get(S.snap.index) : findLimitAt(pos.latitude, pos.longitude, heading);
  const value = found?.limit ?? estimateLimitFromTiles(pos);
  const estimated = !found || Boolean(found.estimated);
  if (value) {
    S.limit = { value, estimated };
    S.limitAt = now;
  } else if (now - S.limitAt > LIMIT_HOLD_MS) {
    S.limit = null;
  }
  renderLimit(pos);
  // Limit şu an bilinmiyorsa eski limitle sesli uyarı verilmez.
  updateSpeedWarning({ limit: value || null, estimated, speedKmh: pos.speedKmh || 0, repeat: S.voice });
}

function renderLimit(pos) {
  const limit = S.limit;
  setText('ndv-limit-val', limit ? String(limit.value) : '--');
  setText('ndv-limit-est', limit?.estimated ? '≈' : '');
  setText('ndv-stat-limit', limit ? `${limit.estimated ? '≈' : ''}${limit.value}` : '--');
  const over = limit && (pos.speedKmh || 0) > limit.value + OVER_TOLERANCE_KMH;
  el('ndv-speed-card')?.classList.toggle('over', Boolean(over));
}

/** Vites rozeti: şu anki vites; öneri varsa ok ve hedef vites. Araç verisi yokken gizlenir. */
/** Araç dış sıcaklığı veriyorsa haritanın solunda gösterilir. */
function renderTemp() {
  const badge = el('ndv-temp-badge');
  if (!badge) return;
  const temp = getOutsideTemp();
  badge.style.display = temp === null ? 'none' : 'block';
  if (temp !== null) badge.textContent = `🌡 ${formatOutsideTemp(temp)}`;
}

function renderGear({ active, ready, progress, gear, advice }) {
  const badge = el('ndv-gear-badge');
  if (!badge) return;
  // Sürüş sırasında rozet hiç kaybolmaz; araçtan veri gelmiyorsa bunu yazar.
  badge.style.display = (active || S.navActive) && isGearFeatureOn() ? 'flex' : 'none';
  setText('ndv-gear-val', active && ready && gear !== null ? String(gear) : '–');
  setText('ndv-gear-note', !active ? (getBluetoothState().status === 'connected' ? 'veri yok' : 'bağlantı yok') : !ready ? `öğreniyor %${Math.round(progress * 100)}` : advice ? `${advice.type === 'up' ? '▲' : '▼'} ${advice.gear}` : 'vites');
  badge.classList.toggle('up', advice?.type === 'up');
  badge.classList.toggle('down', advice?.type === 'down');
}

/** Aracın çevresindeki rota parçalarının limitlerini yeniler; gösterge ve tabelalar buradan okur. */
function refreshRouteLimits() {
  const index = S.snap?.index ?? S.progress;
  // Kısa değişimler ayıklanabilsin diye biraz geriden başlanır.
  let from = index;
  while (from > 0 && S.cum[index] - S.cum[from] < 600) from -= 1;
  const to = Math.min(S.coords.length, index + SIGN_AHEAD_POINTS);
  void preloadRoads(S.coords.slice(from, to).filter((_, i) => i % 4 === 0));
  S.routeLimits = limitsAlongRoute(S.coords, S.cum, S.route?.limits, from, to);
}

/* Rota üstündeki limit tabelaları */
function drawSigns() {
  if (!S.map || !S.coords.length) return;
  const now = Date.now();
  if (now - S.signAt < 2500) return;
  S.signAt = now;
  refreshRouteLimits();
  // Tabela yalnızca İLERİDEKİ limit değişimlerine konur; şu anki limit zaten üstteki rozette.
  const signs = [];
  const here = S.snap?.index ?? S.progress;
  let last = S.routeLimits.get(here)?.limit ?? null;
  for (const [i, { limit, estimated }] of S.routeLimits) {
    if (i <= here || limit === last || estimated) continue;
    last = limit;
    signs.push({ lat: S.coords[i][0], lon: S.coords[i][1], limit });
  }
  const keep = new Set();
  for (const sign of signs) {
    const key = `${sign.lat.toFixed(5)}_${sign.lon.toFixed(5)}_${sign.limit}`;
    keep.add(key);
    if (S.signMarkers.has(key)) continue;
    const node = document.createElement('div');
    node.className = 'ndv-sign';
    node.textContent = String(sign.limit);
    const marker = new maplibregl.Marker({ subpixelPositioning: true, element: node, rotationAlignment: 'viewport', pitchAlignment: 'viewport' }).setLngLat([sign.lon, sign.lat]).addTo(S.map);
    S.signMarkers.set(key, marker);
  }
  for (const [key, marker] of S.signMarkers) {
    if (!keep.has(key)) { marker.remove(); S.signMarkers.delete(key); }
  }
  refreshSignVisibility();
}

function refreshSignVisibility() {
  const visible = (S.map?.getZoom() ?? 0) >= 13.5;
  for (const marker of S.signMarkers.values()) marker.getElement().style.display = visible ? 'flex' : 'none';
}

function clearSigns() {
  for (const marker of S.signMarkers.values()) marker.remove();
  S.signMarkers.clear();
}

async function preloadRouteLimits(coords) {
  // Rota boyunca ≈4 km'de bir örnek alıp çevre hücrelerini indirir (en fazla 24 hücre, 2 paralel).
  const samples = [];
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    acc += haversineM(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    if (acc > 3500) { samples.push(coords[i]); acc = 0; }
  }
  samples.unshift(coords[0]);
  const queue = samples.slice(0, 24);
  const worker = async () => {
    while (queue.length) {
      const [lat, lon] = queue.shift();
      await preloadLimitsAround(lat, lon);
    }
  };
  await Promise.all([worker(), worker()]);
  drawSigns();
}

/* ------------------------------------------------------------------ kameralar */

function drawCameras(cameras) {
  if (!S.map) return;
  S.cameraMarkers.forEach((m) => m.remove());
  S.cameraMarkers = (cameras ?? []).slice(0, 60).map((c) => {
    const node = document.createElement('div');
    node.className = 'ndv-cam';
    node.textContent = '◉';
    return new maplibregl.Marker({ subpixelPositioning: true, element: node, rotationAlignment: 'viewport', pitchAlignment: 'viewport' }).setLngLat([c.lon, c.lat]).addTo(S.map);
  });
}

/* ------------------------------------------------------------------ rota */

function buildRouteData(route) {
  S.route = route;
  S.coords = route.coordinates;
  S.routeLimits = null;
  S.signAt = 0;
  S.cum = [0];
  for (let i = 1; i < S.coords.length; i++) {
    S.cum[i] = S.cum[i - 1] + haversineM(S.coords[i - 1][0], S.coords[i - 1][1], S.coords[i][0], S.coords[i][1]);
  }
  S.total = S.cum[S.cum.length - 1] || 1;
  S.progress = 0;
  S.steps = route.steps ?? [];
  locateStepsOnRoute(S.steps);
  S.stepIndex = S.steps.length > 1 && /yola çıkın/i.test(S.steps[0].instruction) ? 1 : 0;
  S.stepAnn = { far: false, near: false };
  S.minStepDist = Infinity;
  S.offHits = 0;
  applyTraffic();
  void refreshRouteTraffic();
}

/**
 * Her talimatın rota üzerindeki yerini (başlangıçtan metre: step.along) bulur. Dönüşe kalan mesafe artık kuş
 * uçuşu değil YOL BOYUNCA ölçülür: virajlı yolda/kavşak yakınında talimat erken geçilmiyor, "300 m sonra"
 * gerçekten 300 m oluyor. Talimatlar sıralı olduğundan arama bir öncekinin bulunduğu yerden ileriye yapılır;
 * rota aynı noktadan iki kez geçse bile (dönüş/yonca kavşak) doğru geçiş seçilir.
 */
function locateStepsOnRoute(steps) {
  const n = S.coords.length;
  let from = 0;
  for (const step of steps) {
    step.along = null;
    if (!step.location || n < 2) continue;
    let best = { dist: Infinity, i: from, t: 0 };
    for (let i = from; i < n - 1; i++) {
      const r = projectOnSegment(step.location[0], step.location[1], S.coords[i], S.coords[i + 1]);
      if (r.dist < best.dist) best = { dist: r.dist, i, t: r.t };
      else if (best.dist < 12) break; // yakın eşleşme bulundu ve uzaklaşmaya başladı: ilk geçiş budur
    }
    if (best.dist < 60) {
      step.along = S.cum[best.i] + (S.cum[best.i + 1] - S.cum[best.i]) * best.t;
      from = best.i;
    }
  }
}

/** Noktanın bir doğru parçasına izdüşümü: {dist (m), t (0-1), lat, lon}. */
function projectOnSegment(lat, lon, a, b) {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  const ax = (a[1] - lon) * kx;
  const ay = (a[0] - lat) * ky;
  const dx = (b[1] - a[1]) * kx;
  const dy = (b[0] - a[0]) * ky;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
  return { dist: Math.hypot(ax + t * dx, ay + t * dy), t };
}

/**
 * Konumu ROTA ÇİZGİSİNE (köşe noktalarına değil, doğru parçalarına) göre yerleştirir. Köşe mesafesiyle
 * seyrek noktalı düz yolda araç rotada olsa bile "sapmış" görünüp gereksiz yeniden rota ve titreme yaratıyordu.
 * S.snap: rotadaki izdüşüm noktası ve başlangıçtan mesafesi (along).
 */
function updateProgress(pos) {
  const n = S.coords.length;
  if (n < 2) return Infinity;
  const scan = (from, to) => {
    let best = { dist: Infinity, i: S.progress, t: 0 };
    for (let i = from; i <= to; i++) {
      const r = projectOnSegment(pos.latitude, pos.longitude, S.coords[i], S.coords[i + 1]);
      if (r.dist < best.dist) best = { dist: r.dist, i, t: r.t };
    }
    return best;
  };
  let best = scan(Math.max(0, S.progress - 3), Math.min(n - 2, S.progress + 150));
  if (best.dist > OFF_ROUTE_METERS) {
    const all = scan(0, n - 2); // pencere dışına çıkılmış olabilir (kestirme)
    if (all.dist < best.dist) best = all;
  }
  const a = S.coords[best.i];
  const b = S.coords[best.i + 1];
  S.snap = {
    lat: a[0] + (b[0] - a[0]) * best.t,
    lon: a[1] + (b[1] - a[1]) * best.t,
    along: S.cum[best.i] + (S.cum[best.i + 1] - S.cum[best.i]) * best.t,
    dist: best.dist,
    index: best.i,
  };
  // Eşik GPS doğruluğuna göre (28-45 m): iyi sinyalde sapma çabuk anlaşılır, zayıf sinyalde gereksiz yeniden rota olmaz.
  const threshold = Math.max(28, Math.min(OFF_ROUTE_METERS, (pos.accuracy || 15) * 1.2 + 12));
  // Rotanın tersine/yan yöne gidiyorsak (yanlış dönüş) mesafe artmasını beklemeden sapma sayılır.
  let diverging = false;
  if ((pos.speedKmh || 0) > 8 && best.dist > 18 && S.headingKnown) {
    const segBearing = bearingDeg(a[0], a[1], b[0], b[1]);
    diverging = Math.abs(shortestDelta(S.heading, segBearing)) > 70;
  }
  if (best.dist <= threshold && !diverging) { S.progress = Math.max(S.progress, best.i); S.offHits = 0; }
  else S.offHits += diverging && best.dist > threshold ? 2 : 1;
  return best.dist;
}

/** Araç rotada mı (yol boyu mesafe kullanılabilir mi)? */
const onRouteForAlong = (step) => step?.along != null && S.navActive && S.snap && S.snap.dist <= 60;

function distanceToNextStep(pos) {
  const step = S.steps[S.stepIndex];
  if (!step) return null;
  if (onRouteForAlong(step)) return Math.max(0, step.along - S.snap.along);
  return haversineM(pos.latitude, pos.longitude, step.location[0], step.location[1]);
}

const LANE_ARROWS = { STRAIGHT: '↑', RIGHT: '→', SLIGHT_RIGHT: '↗', SHARP_RIGHT: '↘', LEFT: '←', SLIGHT_LEFT: '↖', SHARP_LEFT: '↙', UTURN_LEFT: '↶', UTURN_RIGHT: '↷' };

/** Yaklaşan kavşakta şerit yönlendirmesi (TomTom verisi varsa): her şerit için ok, önerilen şerit yeşil çerçeveli. */
function renderLanes() {
  const box = el('ndv-lanes');
  if (!box) return;
  const along = S.snap?.along ?? (S.cum[S.progress] ?? 0);
  const sec = (S.route?.lanes ?? []).find((l) => (S.cum[l.to] ?? 0) > along - 15 && (S.cum[l.from] ?? 0) - along < 450);
  if (!sec) { box.style.display = 'none'; return; }
  const sig = JSON.stringify(sec.lanes);
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = sec.lanes.map((ln) => `<div class="ln${ln.follow ? ' on' : ''}">${(ln.directions ?? []).map((d) => LANE_ARROWS[d] ?? '').join('')}</div>`).join('');
  }
  box.style.display = 'flex';
}

function renderGuidance(pos) {
  renderLanes();
  const along = S.snap && S.snap.dist <= 60 ? S.snap.along : S.cum[S.progress] ?? 0;
  const remainingM = Math.max(0, S.total - along);
  const remainingMin = (S.route.durationMinutes || 0) * (remainingM / S.total);
  setText('ndv-stat-dist', (remainingM / 1000).toFixed(remainingM < 10000 ? 1 : 0));
  setText('ndv-stat-eta', formatEta(remainingMin));
  setText('ndv-trip-time', formatRemaining(remainingMin));
  setText('ndv-trip-dist', formatDistKm(remainingM / 1000));
  setText('ndv-trip-eta', formatEta(remainingMin));
  setNavigationText(`${formatRemaining(remainingMin)} · ${formatDistKm(remainingM / 1000)} kaldı · varış ${formatEta(remainingMin)}`);

  const step = S.steps[S.stepIndex];
  if (!step) return;
  const alongMode = onRouteForAlong(step);
  const d = distanceToNextStep(pos);
  setText('ndv-turn-distance', formatMeters(d));
  setText('ndv-turn-instruction', step.instruction);
  setText('ndv-turn-road', step.name ? step.name : '');
  setText('ndv-turn-arrow', arrowFor(step.instruction));

  const speedMs = (pos.speedKmh || 0) / 3.6;
  const farThreshold = Math.min(1500, Math.max(300, speedMs * 30));
  const nearThreshold = Math.max(60, Math.min(260, speedMs * 8));
  const instruction = lowerFirst(step.instruction);
  const isArrive = /ulaştınız/i.test(step.instruction);

  if (d <= nearThreshold && !S.stepAnn.near) {
    S.stepAnn.near = true;
    S.stepAnn.far = true;
    say(isArrive ? 'Hedefe ulaşmak üzeresiniz.' : `${step.instruction}.`);
  } else if (d <= farThreshold && d > nearThreshold && !S.stepAnn.far) {
    S.stepAnn.far = true;
    say(`${formatMeters(d).replace('km', 'kilometre').replace(' m', ' metre')} sonra ${instruction}.`);
  }

  // Dönüş geçildi mi? Rotadaysa: manevra noktasına yol boyunca varıldı. Rota dışındaysa (yedek): yakın bir
  // noktadan sonra uzaklaşmaya başladık.
  S.minStepDist = Math.min(S.minStepDist, d);
  const passed = alongMode ? d < 8 : (d < 28 || (S.minStepDist < 70 && d > S.minStepDist + 35));
  if (passed && !isArrive) {
    S.stepIndex += 1;
    S.stepAnn = { far: false, near: false };
    S.minStepDist = Infinity;
  }
}

function checkArrival(pos) {
  if (!S.dest) return false;
  return haversineM(pos.latitude, pos.longitude, S.dest.lat, S.dest.lon) < ARRIVAL_METERS;
}

/* ------------------------------------------------ duraklar (ara noktalar) */

function renderStops() {
  const box = el('ndv-stops');
  if (!box) return;
  if (!S.stops.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
  box.style.display = 'block';
  box.innerHTML = `<div class="st-head"><span>Duraklar ve geçişler (${S.stops.length})</span>${S.stops.length > 1 ? '<button type="button" data-st="opt">⇅ En iyi sıra</button>' : ''}</div>`
    + S.stops.map((st, i) => `<div class="st-row"><b>${st.pass ? '↪' : i + 1}</b><span>${escapeHtml(st.label)}${st.pass ? ' (geçiş)' : ''}</span><button type="button" data-st="up" data-i="${i}"${i === 0 ? ' disabled' : ''}>↑</button><button type="button" data-st="down" data-i="${i}"${i === S.stops.length - 1 ? ' disabled' : ''}>↓</button><button type="button" data-st="del" data-i="${i}">✕</button></div>`).join('');
  box.onclick = async (e) => {
    const act = e.target?.dataset?.st;
    if (!act) return;
    const i = Number(e.target.dataset.i);
    if (act === 'up' && i > 0) [S.stops[i - 1], S.stops[i]] = [S.stops[i], S.stops[i - 1]];
    else if (act === 'down' && i < S.stops.length - 1) [S.stops[i + 1], S.stops[i]] = [S.stops[i], S.stops[i + 1]];
    else if (act === 'del') S.stops.splice(i, 1);
    else if (act === 'opt') { await optimizeStops(); return; }
    renderStops();
    if (S.dest) void routeTo(S.dest);
  };
}

/** Durak ekler; hedef belliyse rota yeni duraklarla hemen yeniden hesaplanır. */
function addStop(item, pass = false) {
  if (!item || !Number.isFinite(item.lat)) return;
  const label = item.title || String(item.label || '').split(',')[0] || 'Durak';
  if (S.stops.some((s) => Math.abs(s.lat - item.lat) < 0.0003 && Math.abs(s.lon - item.lon) < 0.0003)) { banner('Bu durak zaten ekli.', 2000); return; }
  if (S.stops.length >= 8) { banner('En fazla 8 durak eklenebilir.', 3000); return; }
  S.stops.push({ lat: item.lat, lon: item.lon, label, pass });
  renderStops();
  closeSuggestions();
  if (S.dest) { banner(pass ? `"${label}" noktasından geçilecek. Rota yenileniyor…` : `"${label}" durak olarak eklendi. Rota yenileniyor…`, 2500); void routeTo(S.dest); }
  else banner(pass ? `"${label}" geçiş noktası eklendi. Şimdi varış noktasını seç.` : `"${label}" durak olarak eklendi. Şimdi varış noktasını seç.`, 4000);
}

/** Durak sırasını düzenler: TomTom anahtarı varsa servis en iyi sırayı bulur, yoksa en yakın komşu yöntemiyle. */
async function optimizeStops() {
  if (!S.dest || S.stops.length < 2) return;
  if (!hasTomTom()) {
    const from = S.lastPos || getLastPosition();
    let cur = { lat: from.latitude, lon: from.longitude };
    const left = [...S.stops];
    const ordered = [];
    while (left.length) {
      let bi = 0;
      left.forEach((p, i) => { if (haversineM(cur.lat, cur.lon, p.lat, p.lon) < haversineM(cur.lat, cur.lon, left[bi].lat, left[bi].lon)) bi = i; });
      cur = left[bi];
      ordered.push(left.splice(bi, 1)[0]);
    }
    S.stops = ordered;
    renderStops();
    await routeTo(S.dest);
    banner('Duraklar en yakından en uzağa sıralandı.', 3000);
    return;
  }
  await routeTo(S.dest, { optimize: true });
}

/** Rotanın tamamını (şu anki, küçülmüş) harita penceresine sığdırır; hız/limit rozetleri ve sağ düğmeler için boşluk bırakır. */
function fitRouteInView(duration) {
  if (!S.map || !S.coords?.length) return;
  S.map.resize();
  const bounds = new maplibregl.LngLatBounds();
  S.coords.forEach(([lat, lon]) => bounds.extend([lon, lat]));
  const pos = S.lastPos || getLastPosition();
  if (pos) bounds.extend([pos.longitude, pos.latitude]);
  S.map.fitBounds(bounds, { padding: { top: 120, bottom: 50, left: 50, right: 125 }, duration, maxZoom: 16 });
}

/**
 * Rota servislerine verilecek gidiş yönü: yalnızca araç gerçekten hareket ediyorsa ve yön biliniyorsa.
 * Rota, aracın baktığı yönden başlar (bölünmüş yolda karşı şeritten başlayıp U dönüşü istemez).
 */
function routingHeading() {
  return S.headingKnown && (S.lastPos?.speedKmh ?? 0) > 5 ? S.heading : null;
}

/**
 * Rota başlangıcı için TAZE konum: son konum 20 sn'den eskiyse (GPS kopmuş, uygulama arka plandaydı) yenisi
 * en çok 4 sn beklenir. Eski konumdan rota çizilince araç rotanın dışında başlıyor, hemen yeniden rota oluyordu.
 */
function freshPosition(maxAgeMs = 20000, waitMs = 4000) {
  const current = S.lastPos || getLastPosition();
  if (current && Date.now() - (current.timestamp ?? 0) <= maxAgeMs) return Promise.resolve(current);
  return new Promise((resolve) => {
    let off = null;
    const timer = setTimeout(() => { off?.(); resolve(S.lastPos || getLastPosition()); }, waitMs);
    off = onPosition((p) => {
      if (Date.now() - (p.timestamp ?? 0) > maxAgeMs) return;
      clearTimeout(timer);
      off?.();
      resolve(p);
    });
  });
}

async function routeTo(dest, { optimize = false } = {}) {
  closeSuggestions();
  S.pendingFavorite = null;
  const stalePos = !S.lastPos || Date.now() - (S.lastPos.timestamp ?? 0) > 20000;
  if (stalePos) msg('Güncel konum alınıyor…');
  const from = await freshPosition();
  if (!from) { msg('Konum henüz alınamadı.'); return; }
  msg('Rota hesaplanıyor…');
  try {
    const routes = await getDrivingRoute({ lat: from.latitude, lon: from.longitude }, { lat: dest.lat, lon: dest.lon }, { destinationLabel: dest.label, via: S.stops, pass: S.stops.map((x) => Boolean(x.pass)), optimize, heading: routingHeading() });
    if (!routes?.length) { msg('Rota bulunamadı. İnternet bağlantınızı kontrol edin.'); return; }
    if (routes.optimizedOrder?.length === S.stops.length) { S.stops = routes.optimizedOrder.map((i) => S.stops[i]); renderStops(); banner('Duraklar en iyi sıraya göre düzenlendi.', 3000); }
    S.dest = dest;
    S.alts = routes.slice(0, 3);
    S.altIdx = 0;
    applyRouteChoice(0);
    if (S.destMarker) S.destMarker.remove();
    const flag = document.createElement('div');
    flag.className = 'ndv-dest';
    flag.textContent = '📍';
    S.destMarker = new maplibregl.Marker({ subpixelPositioning: true, element: flag, anchor: 'bottom' }).setLngLat([dest.lon, dest.lat]).addTo(S.map);
    renderAlternatives();
    show('ndv-summary', 'flex');
    show('ndv-action-row', 'flex');
    el('ndv-input')?.blur(); // klavye kapanır, Başlat düğmesinin üstünü örtmez
    const root = el('ndv-root');
    if (root) { root.classList.add('ndv-route-ready'); root.scrollTop = 0; }
    msg(S.alts.length > 1 ? 'Rota hazır. Alternatiflerden birini seçebilir ya da başlatabilirsiniz.' : 'Rota hazır. Başlatmak için dokunun.');

    // Rotanın tamamı görünsün: paneller açılınca harita penceresi küçülür, bu yüzden boyut oturduktan sonra sığdırılır.
    setFollow(false);
    S.map.easeTo({ pitch: 0, bearing: 0, duration: 0 });
    S.camPitch = null;
    fitRouteInView(900);
    [350, 900].forEach((t) => setTimeout(() => { if (!S.follow && !S.navActive && S.dest === dest) fitRouteInView(300); }, t));
    void preloadRouteLimits(S.coords);
  } catch (error) {
    logWarn('navigation', 'Rota hesaplanamadı', error);
    msg('Rota hesaplanamadı.');
  }
}

/** Seçilen rotayı etkin yapar: veriyi kurar, çizer, özeti günceller, diğerlerini gri çizer. */
function applyRouteChoice(index) {
  const best = S.alts[index];
  if (!best) return;
  S.altIdx = index;
  buildRouteData(best);
  addRouteLayers();
  updateRouteLine();
  S.routeDrawnProgress = S.progress;
  S.map?.getSource('alt-routes')?.setData({
    type: 'FeatureCollection',
    features: S.alts.filter((_, i) => i !== index).map((r) => lineData(r.coordinates)),
  });
  setText('ndv-sum-label', `${S.dest?.label ?? ''}${S.stops.length ? ` (+${S.stops.length} durak)` : ''}`);
  setText('ndv-sum-dist', formatDistKm(best.distanceKm));
  setText('ndv-sum-dur', `${formatRemaining(best.durationMinutes)}${best.trafficDelayMin >= 2 ? ` · trafik +${Math.round(best.trafficDelayMin)} dk` : ''} · ${best.source === 'google' ? 'Google' : best.source === 'tomtom' ? 'TomTom' : 'OSM'}`);
  setText('ndv-stat-dist', best.distanceKm.toFixed(best.distanceKm < 10 ? 1 : 0));
  setText('ndv-stat-eta', formatEta(best.durationMinutes));
  renderAlternatives();
  void preloadRouteLimits(S.coords);
}

function renderAlternatives() {
  const box = el('ndv-alts');
  if (!box) return;
  if (!S.alts || S.alts.length < 2 || S.navActive) { box.style.display = 'none'; return; }
  const fastest = Math.min(...S.alts.map((r) => r.durationMinutes));
  box.innerHTML = S.alts.map((r, i) => {
    const diff = Math.round(r.durationMinutes - fastest);
    return `<button type="button" data-alt="${i}" class="${i === S.altIdx ? 'on' : ''}">${Math.max(1, Math.round(r.durationMinutes))} dk · ${formatDistKm(r.distanceKm)}<small>${r.tag ? `${r.tag}${diff > 0 ? ` · +${diff} dk` : ''}` : diff <= 0 ? 'En hızlı' : `+${diff} dk`}${i === 0 ? ' · önerilen' : ''}</small></button>`;
  }).join('');
  box.style.display = 'flex';
  box.querySelectorAll('[data-alt]').forEach((b) => { b.onclick = () => applyRouteChoice(Number(b.dataset.alt)); });
}

const formatDistKm = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`);

async function reroute() {
  if (!S.dest || S.rerouteBusy || Date.now() - S.lastRerouteAt < REROUTE_COOLDOWN_MS) return;
  S.rerouteBusy = true;
  S.lastRerouteAt = Date.now();
  banner('Rotadan çıktınız. Yeni rota hesaplanıyor…', 0);
  if (!S.rerouteSpoken || Date.now() - S.rerouteSpoken > 15000) say('Rota yeniden hesaplanıyor.');
  S.rerouteSpoken = Date.now();
  const wasActive = S.navActive;
  logInfo('navigation', 'Yeniden rota başladı');
  try {
    let routes = null;
    // En fazla 3 deneme: önce ~2 sn ilerideki tahmini noktadan, olmazsa doğrudan şu anki konumdan.
    for (let attempt = 0; attempt < 3 && !routes?.length; attempt++) {
      const cur = S.lastPos;
      const ahead = attempt === 0 ? Math.min(60, ((cur.speedKmh || 0) / 3.6) * 2) : 0;
      const rad = (S.heading * Math.PI) / 180;
      const from = S.headingKnown && ahead > 5
        ? { latitude: cur.latitude + (ahead * Math.cos(rad)) / 110540, longitude: cur.longitude + (ahead * Math.sin(rad)) / (111320 * Math.cos((cur.latitude * Math.PI) / 180)) }
        : cur;
      routes = await getDrivingRoute({ lat: from.latitude, lon: from.longitude }, { lat: S.dest.lat, lon: S.dest.lon }, { destinationLabel: S.dest.label, cache: false, fast: true, via: S.stops, pass: S.stops.map((x) => Boolean(x.pass)), heading: routingHeading() });
      if (!routes?.length && attempt < 2) await new Promise((r) => setTimeout(r, 800));
    }
    if (routes?.length) {
      buildRouteData(routes[0]);
      S.routeDrawnProgress = -1;
      updateRouteLine();
      clearSigns();
      void preloadRouteLimits(S.coords);
      // Art arda yeniden rota: sessiz süre 10 sn'den 60 sn'ye uzar; ilk seferde duyurulur, tekrarlarda sessiz kalınır.
      const now = Date.now();
      S.rerouteStreak = now - (S.rerouteDoneAt || 0) < 90000 ? (S.rerouteStreak || 0) + 1 : 1;
      S.rerouteDoneAt = now;
      S.rerouteQuietUntil = now + Math.min(60000, 10000 * 2 ** (S.rerouteStreak - 1));
      S.offHits = 0;
      if (wasActive && !S.follow) setFollow(true);
      logInfo('navigation', `Yeniden rota hazır: ${routes[0].distanceKm.toFixed(1)} km (art arda ${S.rerouteStreak})`);
      if (S.rerouteStreak <= 1) banner('Yeni rota hazır.', 2500); else hideBanner();
    } else {
      logWarn('navigation', 'Yeniden rota: 3 denemede de rota alınamadı');
      banner('Rota alınamadı (internet bağlantısı?). Tekrar deneniyor…', 6000);
      S.lastRerouteAt = Date.now() - REROUTE_COOLDOWN_MS + 4000; // ~4 sn sonra yeniden dene
    }
  } catch (error) {
    logWarn('navigation', 'Yeniden rota hesaplanamadı', error);
    banner('Yeni rota hesaplanamadı. Tekrar deneniyor…', 5000);
  } finally {
    S.rerouteBusy = false;
  }
}

function startNavigation() {
  if (!S.dest || !S.coords.length) return;
  setNavFullscreen(false);
  S.navActive = true;
  void setNavigationActive(true);
  renderGear(getGearState());
  S.progress = 0;
  S.map?.getSource('alt-routes')?.setData({ type: 'FeatureCollection', features: [] });
  renderAlternatives();
  show('ndv-turn-card', 'flex');
  el('ndv-trip')?.classList.add('on');
  enterFullscreen();
  setFollow(true);
  msg('Navigasyon başladı. İyi yolculuklar!');
  const first = S.steps[S.stepIndex];
  const depart = S.steps[0] && /yola çıkın/i.test(S.steps[0].instruction) ? 'Navigasyon başladı. ' : '';
  say(`${depart}${first ? `${formatMeters(distanceToNextStep(S.lastPos ?? getLastPosition() ?? { latitude: S.coords[0][0], longitude: S.coords[0][1] })).replace(' m', ' metre')} sonra ${lowerFirst(first.instruction)}.` : 'İyi yolculuklar.'}`);
  keepAwake(true);
  if (S.lastPos) { updateProgress(S.lastPos); renderGuidance(S.lastPos); moveCamera(); }
}

function finishNavigation(arrived = true) {
  S.navActive = false;
  void setNavigationActive(false);
  renderGear(getGearState());
  show('ndv-turn-card', 'none');
  el('ndv-trip')?.classList.remove('on');
  exitFullscreen();
  placeNavigation();
  keepAwake(false);
  clearSigns();
  if (arrived) {
    msg('Hedefinize ulaştınız.');
    say('Hedefinize ulaştınız.');
  }
  S.map?.easeTo({ pitch: 0, duration: 600 });
  S.camPitch = null;
}

function cancelRoute() {
  S.navActive = false;
  void setNavigationActive(false);
  renderGear(getGearState());
  S.alts = [];
  S.map?.getSource('alt-routes')?.setData({ type: 'FeatureCollection', features: [] });
  renderAlternatives();
  S.dest = null;
  S.stops = [];
  renderStops();
  S.route = null;
  S.coords = [];
  S.steps = [];
  S.snap = null;
  if (S.fix) S.fix = { ...S.fix, snapped: false }; // araç artık olmayan rotaya göre ilerletilmesin
  S.destMarker?.remove();
  S.destMarker = null;
  clearSigns();
  updateRouteLine();
  applyTraffic();
  show('ndv-summary', 'none');
  show('ndv-action-row', 'none');
  el('ndv-root')?.classList.remove('ndv-route-ready');
  show('ndv-turn-card', 'none');
  el('ndv-trip')?.classList.remove('on');
  setText('ndv-stat-dist', '--');
  setText('ndv-stat-eta', '--');
  exitFullscreen();
  placeNavigation();
  keepAwake(false);
  setFollow(true);
  msg('Navigasyon hazır.');
}

async function keepAwake(on) {
  try {
    await holdScreenAwake(on);
  } catch { /* ekran açık tutma zorunlu değil */ }
}

/* ------------------------------------------------------------------ tam ekran */

function enterFullscreen() {
  el('ndv-root')?.classList.add('ndv-fullscreen');
  S.fullscreen = true;
  [50, 200, 500].forEach((t) => setTimeout(() => S.map?.resize(), t));
}

function exitFullscreen() {
  el('ndv-root')?.classList.remove('ndv-fullscreen');
  S.fullscreen = false;
  setTimeout(() => S.map?.resize(), 80);
}

/* ------------------------------------------------------------------ küçük pencere */

/** Navigasyon ekranı kapalıyken haritanın taşındığı kutu: uygulama içinde sürüklenebilir küçük pencere. */
function miniHost() {
  let host = el('ndv-mini');
  if (host) return host;
  host = document.createElement('div');
  host.id = 'ndv-mini';
  host.innerHTML = '<button type="button" id="ndv-mini-close" aria-label="Küçük pencereyi kapat">×</button>';
  document.body.appendChild(host);
  host.querySelector('#ndv-mini-close').addEventListener('click', (e) => { e.stopPropagation(); S.miniClosed = true; placeNavigation(); });

  let drag = null;
  host.addEventListener('pointerdown', (e) => {
    if (host.dataset.mode !== 'mini' || e.target.closest('button')) return;
    const r = host.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height, moved: false };
    host.setPointerCapture(e.pointerId);
  });
  host.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 8) return;
    drag.moved = true;
    host.style.left = `${Math.max(4, Math.min(window.innerWidth - drag.w - 4, drag.left + dx))}px`;
    host.style.top = `${Math.max(4, Math.min(window.innerHeight - drag.h - 4, drag.top + dy))}px`;
    host.style.right = 'auto';
    host.style.bottom = 'auto';
  });
  host.addEventListener('pointerup', () => {
    const tapped = drag && !drag.moved;
    drag = null;
    if (tapped) navigateTo('navigation-drive');
  });
  host.addEventListener('pointercancel', () => { drag = null; });
  // Ekran dönünce eski konum dışarıda kalmasın.
  window.addEventListener('resize', () => { if (host.dataset.mode === 'mini') host.style.cssText = ''; });
  return host;
}

/**
 * Harita nerede görünecek: navigasyon ekranında (normal), başka ekrandayken uygulama içi küçük pencerede ("mini"),
 * uygulamanın dışındayken Android'in küçük penceresinde ("pip"). Aynı harita taşınır, navigasyon kesilmez.
 */
function placeNavigation() {
  const root = el('ndv-root');
  const view = document.querySelector('[data-view="navigation-drive"]');
  if (!root || !view) return;
  const mode = S.inPip ? 'pip' : S.navActive && getActiveView() !== 'navigation-drive' && !S.miniClosed ? 'mini' : '';
  const host = miniHost();
  if (mode !== (host.dataset.mode ?? '')) {
    host.dataset.mode = mode;
    host.style.cssText = '';
  }
  const target = mode ? host : view;
  if (root.parentElement !== target) target.appendChild(root);
  root.classList.toggle('ndv-mini', Boolean(mode));
  if (S.mini === Boolean(mode)) return;
  S.mini = Boolean(mode);
  if (S.navActive) setFollow(true);
  [0, 150, 500].forEach((t) => setTimeout(() => S.map?.resize(), t));
}

/* ------------------------------------------------------------------ konum akışı */

function onPositionUpdate(pos) {
  if (S.waitingFix) { S.waitingFix = false; msg(''); }
  S.lastPos = pos;
  if (!S.map) { initMap(pos.latitude, pos.longitude); }
  if (!S.map) { updateLimit(pos); return; }

  const speed = Math.round(pos.speedKmh || 0);
  setText('ndv-speed-val', String(speed));
  setText('ndv-stat-speed', String(speed));
  const srcEl = el('ndv-speed-src');
  if (srcEl) { srcEl.textContent = pos.speedSource === 'obd' ? 'OBD' : 'GPS'; srcEl.className = pos.speedSource === 'obd' ? '' : 'gps'; }

  if (S.navActive && S.coords.length) {
    updateProgress(pos);
    updateRouteLineThrottled();
    if (S.stops.length && haversineM(pos.latitude, pos.longitude, S.stops[0].lat, S.stops[0].lon) < 45) {
      const reached = S.stops.shift();
      renderStops();
      if (!reached.pass) {
        banner(`Durağa ulaştınız: ${reached.label}`, 4000);
        say(`Durağa ulaştınız. ${reached.label}.`, { interrupt: false });
      }
    }
    if (checkArrival(pos)) { updateHeading(pos); registerFix(pos); finishNavigation(true); return; }
    renderGuidance(pos);
    // Duran araç (park/yolun dışı) ve yeni rotadan hemen sonraki sessiz dönem yeniden rota tetiklemez: aksi halde yol dışındaki araç için sürekli rota üretilip harita sıfırlanıyordu.
    if (S.offHits >= OFF_ROUTE_HITS && (pos.speedKmh || 0) >= 5 && Date.now() >= (S.rerouteQuietUntil || 0)) void reroute();
    drawSigns();
  } else {
    S.snap = null;
  }

  updateHeading(pos);
  registerFix(pos);
  updateLimit(pos); // rotadaki yer ve yön güncellendikten SONRA: limit her zaman şu anki yol parçasınındır
}

/* ------------------------------------------------------------------ arama ve kısayollar */

const RECENTS_KEY = 'sda.nav.recents';
const QUICK_CATEGORIES = [
  ['fuel', '⛽ Benzinlik'], ['pharmacy', '💊 Eczane'], ['market', '🛒 Market'], ['restaurant', '🍴 Restoran'],
  ['cafe', '☕ Kafe'], ['mall', '🏬 AVM'], ['hospital', '🏥 Hastane'], ['parking', '🅿 Otopark'], ['service', '🔧 Servis'],
];

function loadRecents() {
  try { return JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]'); } catch { return []; }
}

function saveRecent(dest) {
  try {
    const list = loadRecents().filter((r) => !(Math.abs(r.lat - dest.lat) < 0.0005 && Math.abs(r.lon - dest.lon) < 0.0005));
    list.unshift({ title: dest.title || dest.label, subtitle: dest.subtitle || '', lat: dest.lat, lon: dest.lon });
    localStorage.setItem(RECENTS_KEY, JSON.stringify(list.slice(0, 6)));
  } catch { /* depolama dolu/kapalı: önemsiz */ }
}

const SOURCE_LABELS = { photon: 'OpenStreetMap', nominatim: 'OpenStreetMap', overpass: 'OpenStreetMap', tomtom: 'TomTom', google: 'Google', recent: 'Son gidilen', fav: '★ Favori' };
const sourceBadge = (x) => (SOURCE_LABELS[x.source] ? `<i class="ndv-src ndv-src-${x.source}">${SOURCE_LABELS[x.source]}</i>` : '');

const escapeHtml = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const formatKm = (km) => (km === null || km === undefined ? '' : km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`);

/**
 * Google yazarken önerisinin koordinatı yoktur (yalnızca yer kimliği): seçilince konumu alınır. Diğer
 * kaynakların sonuçları olduğu gibi döner.
 * @returns {Promise<object|null>}
 */
async function resolveItem(x) {
  if (Number.isFinite(x?.lat) && Number.isFinite(x?.lon)) return x;
  if (!x?.placeId) return null;
  msg('Konum alınıyor…');
  const loc = await googlePlaceLocation(x.placeId);
  if (!loc) { banner('Seçilen yerin konumu alınamadı. Tekrar deneyin.', 4000); return null; }
  return { ...x, lat: loc.lat, lon: loc.lon, subtitle: x.subtitle || loc.address };
}

async function chooseDestination(picked) {
  const label = picked.title || String(picked.label || '').split(',')[0];
  el('ndv-input').value = label;
  closeSuggestions();
  const x = await resolveItem(picked);
  if (!x) return;
  saveRecent(x);
  await routeTo({ lat: x.lat, lon: x.lon, label: [x.title, x.subtitle].filter(Boolean).join(', ').split(',').slice(0, 3).join(', ') || label });
}

/** Öneri listesini kapatır ve süren aramayı geçersiz kılar: geç gelen sonuç listeyi yeniden açamaz. */
function closeSuggestions() {
  S.searchSeq += 1;
  clearTimeout(S.searchTimer);
  show('ndv-suggestions', 'none');
}

/** Öneri kutusunu çizer: isteğe bağlı kategori düğmeleri + sonuç satırları (ad, ek bilgi, uzaklık). */
function renderSuggestions(items, { chips = false, heading = '', googleQuery = '' } = {}) {
  const box = el('ndv-suggestions');
  if (!box) return;
  const chipsHtml = chips ? `<div class="ndv-chips">${QUICK_CATEGORIES.map(([id, text]) => `<button type="button" class="ndv-chip" data-cat="${id}">${text}</button>`).join('')}</div>` : '';
  const head = heading ? `<div class="ndv-sug-head">${escapeHtml(heading)}</div>` : '';
  const rows = items.map((x, i) => `<button type="button" class="ndv-sug" data-i="${i}"><span><b>${escapeHtml(x.title)}</b>${x.subtitle ? `<small>${escapeHtml(x.subtitle)}</small>` : ''}${sourceBadge(x)}</span>${x.distanceKm !== null && x.distanceKm !== undefined ? `<em>${formatKm(x.distanceKm)}</em>` : ''}${x.favId ? '' : '<span class="ndv-add" data-add="1" role="button" aria-label="Durak olarak ekle">＋ Durak</span>'}${x.favId ? `<span class="ndv-del" data-del="${escapeHtml(x.favId)}" role="button" aria-label="Favoriyi sil">✕</span>` : ''}</button>`).join('');
  const gmaps = googleQuery ? `<button type="button" class="ndv-sug ndv-gmaps"><span><b>Google Haritalar'da ara</b><small>"${escapeHtml(googleQuery)}" için Google'da arat, rotayı oradan aç</small></span></button>` : '';
  if (!chipsHtml && !rows && !gmaps) { show('ndv-suggestions', 'none'); return; }
  box.innerHTML = chipsHtml + head + rows + gmaps;
  box.querySelector('.ndv-gmaps')?.addEventListener('click', () => {
    const p = S.lastPos || getLastPosition();
    void Browser.open({ url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(googleQuery)}${p ? `&center=${p.latitude},${p.longitude}` : ''}` });
  });
  show('ndv-suggestions', 'block');
  box.querySelectorAll('.ndv-sug[data-i]').forEach((button) => {
    button.onclick = (e) => {
      if (e.target?.dataset?.add) { void resolveItem(items[Number(button.dataset.i)]).then((it) => { if (it) addStop(it); }); return; }
      const del = e.target?.dataset?.del;
      if (del) { void removeFavoriteLocation(del).then(showIdleSuggestions); return; }
      void chooseDestination(items[Number(button.dataset.i)]);
    };
  });
  box.querySelectorAll('.ndv-chip').forEach((chip) => { chip.onclick = () => void searchCategory(chip.dataset.cat); });
}

/** Arama kutusu boşken/odaktayken: son gidilenler + yakındaki yer kategorileri. */
function showIdleSuggestions() {
  const pos0 = S.lastPos || getLastPosition();
  const favs = listFavoriteLocations().filter((f) => f.id !== 'home' && f.id !== 'work').map((f) => ({
    title: f.label, subtitle: '', lat: f.lat, lon: f.lon ?? f.lng, source: 'fav', favId: f.id,
    distanceKm: pos0 ? haversineM(pos0.latitude, pos0.longitude, f.lat, f.lon ?? f.lng) / 1000 : null,
  }));
  const recents = loadRecents().map((r) => ({ ...r, distanceKm: null }));
  const pos = S.lastPos || getLastPosition();
  if (pos) recents.forEach((r) => { r.distanceKm = haversineM(pos.latitude, pos.longitude, r.lat, r.lon) / 1000; });
  renderSuggestions([...favs, ...recents], { chips: true, heading: favs.length ? 'Favoriler ve son gidilenler' : recents.length ? 'Son gidilenler' : '' });
}

/** Benzinlik satırı: marka ve fiyatlar (Harita sekmesindeki listenin yerine). */
function fuelSubtitle(station) {
  const { prices } = getFuelStationCache();
  const brand = resolveStationBrand(station, prices ?? []);
  const eff = effectiveStationPrice(station, brand, prices ?? []);
  const parts = [['Benzin', eff.benzin], ['Motorin', eff.motorin], ['LPG', eff.lpg]].filter(([, v]) => v).map(([n, v]) => `${n} ${fmtPrice(v)}`);
  return [brand && brand !== station.name ? brand : '', parts.length ? `${eff.approx ? '≈ ' : ''}${parts.join(' · ')} ₺` : ''].filter(Boolean).join(' · ');
}

async function searchCategory(category) {
  const pos = S.lastPos || getLastPosition();
  if (!pos) { msg('Konum alınamadı; yakındaki yerler için konumun gerekiyor.'); return; }
  S.searchSeq += 1;
  const seq = S.searchSeq;
  renderSuggestions([], { chips: true, heading: 'Yakındakiler aranıyor…' });
  try {
    const found = await findNearbyPlaces(category, pos.latitude, pos.longitude, 8000);
    if (seq !== S.searchSeq) return;
    const items = found.slice(0, 8).map((p) => ({ title: p.name, subtitle: category === 'fuel' ? fuelSubtitle(p) : p.brand && p.brand !== p.name ? p.brand : '', lat: p.lat, lon: p.lon, distanceKm: p.distanceKm, source: p.source }));
    renderSuggestions(items, { chips: true, heading: items.length ? 'Yakındakiler (en yakın önce)' : 'Yakında sonuç bulunamadı' });
  } catch (error) {
    logWarn('navigation', 'Kategori araması başarısız', error);
    if (seq !== S.searchSeq) return;
    renderSuggestions([], { chips: true, heading: 'Arama şu an yapılamadı' });
  }
}

/** Yazılan metin bir yer türünü anlatıyorsa ("market", "lokanta", "avm", "park yeri"...) o türün yakındakilerini göster. */
const CATEGORY_WORDS = [
  ['market', ['market', 'supermarket', 'süpermarket', 'bakkal', 'migros', 'bim', 'a101', 'şok', 'carrefour']],
  ['restaurant', ['restoran', 'restaurant', 'lokanta', 'yemek', 'kebap', 'pide', 'lahmacun', 'döner']],
  ['mall', ['avm', 'alışveriş merkezi', 'alisveris merkezi', 'alışveriş', 'mall']],
  ['parking', ['otopark', 'park yeri', 'park', 'parking']],
  ['fuel', ['benzin', 'benzinlik', 'akaryakıt', 'akaryakit', 'petrol', 'istasyon', 'yakıt']],
  ['pharmacy', ['eczane']],
  ['cafe', ['kafe', 'cafe', 'kahve']],
  ['hospital', ['hastane', 'acil', 'sağlık ocağı']],
  ['service', ['servis', 'oto servis', 'tamirci', 'lastikçi']],
];

function detectCategory(query) {
  const q = query.toLocaleLowerCase('tr-TR').trim();
  for (const [category, words] of CATEGORY_WORDS) {
    if (words.some((w) => q === w || (q.length >= 3 && w.startsWith(q)))) return category;
  }
  return null;
}

/**
 * Arama kutusu. Yazarken: Google yazarken önerisi (Google Haritalar'daki kutuyla aynı kaynak) + OpenStreetMap +
 * TomTom birlikte. "Ara"/Enter (explicit): Google metin araması da yapılır (daha çok sonuç, koordinatlı).
 */
function search(query, { explicit = false } = {}) {
  const seq = ++S.searchSeq;
  clearTimeout(S.searchTimer);
  if (!query || query.length < 2) { if (!query) showIdleSuggestions(); else show('ndv-suggestions', 'none'); return; }
  const category = detectCategory(query);
  if (category) { S.searchTimer = setTimeout(() => void searchCategory(category), 250); return; }
  S.searchTimer = setTimeout(async () => {
    try {
      renderSuggestions([], { googleQuery: query, heading: 'Aranıyor…' });
      let results = await searchAddress(query, 8, null, (partial) => {
        if (seq === S.searchSeq && partial.length) renderSuggestions(partial, { googleQuery: query });
      }, { autocomplete: !explicit });
      let heading = '';
      if (!results.length) {
        const words = query.split(/\s+/).filter(Boolean);
        // 1) yer türü kelimesi + isim ("Karabalık avm"): o türün yakındakileri arasında isim eşleşeni, yoksa en yakınlar
        const catWord = words.find((w) => detectCategory(w));
        const pos = S.lastPos || getLastPosition();
        if (catWord && pos) {
          const rest = words.filter((w) => w !== catWord).map((w) => w.toLocaleLowerCase('tr-TR'));
          const list = await findNearbyPlaces(detectCategory(catWord), pos.latitude, pos.longitude, 25000);
          const named = rest.length ? list.filter((p) => rest.every((t) => p.name.toLocaleLowerCase('tr-TR').includes(t))) : [];
          const pick = (named.length ? named : list).slice(0, 8);
          results = pick.map((p) => ({ title: p.name, subtitle: '', lat: p.lat, lon: p.lon, distanceKm: p.distanceKm }));
          heading = named.length ? '' : 'Tam eşleşme yok; yakındaki benzer yerler';
        }
        // 2) hâlâ boşsa son kelimeyi atıp tekrar dene ("Karabalık avm" -> "Karabalık")
        if (!results.length && words.length > 1) results = await searchAddress(words.slice(0, -1).join(' '), 8, null, null, { autocomplete: !explicit });
      }
      if (seq !== S.searchSeq) return;
      renderSuggestions(results, { googleQuery: query, heading });
    } catch (error) {
      logWarn('navigation', 'Adres araması başarısız', error);
    }
  }, explicit ? 0 : hasGooglePlaces() ? 350 : 280);
}

/** Favori yer çipleri (Ev/İş dışındakiler) + haritada ★ işaretleri; favoriler değişince yenilenir. */
function refreshFavorites() {
  const all = listFavoriteLocations();
  const row = el('ndv-fav-row');
  if (row) {
    const list = S.favEdit ? all : all.filter((f) => f.id !== 'home' && f.id !== 'work');
    row.style.display = all.length ? 'flex' : 'none';
    row.innerHTML = `<button type="button" data-favedit="1" style="background:${S.favEdit ? '#FF8A3D' : '#2b3442'};border-color:transparent;color:${S.favEdit ? '#1b1206' : '#fff'}">${S.favEdit ? '✓ Bitti' : '✎ Düzenle'}</button>`
      + list.map((f) => `<button type="button" data-fav="${escapeHtml(f.id)}">${S.favEdit ? '✎' : f.id === 'home' ? '⌂' : f.id === 'work' ? '▣' : '★'} ${escapeHtml(f.label)}</button>`).join('');
    row.onclick = (e) => {
      if (e.target?.dataset?.favedit) { S.favEdit = !S.favEdit; closePin(); refreshFavorites(); return; }
      const id = e.target?.dataset?.fav;
      if (!id) return;
      if (S.favEdit) showFavEditor(getFavoriteLocation(id)); else void goFavorite(id);
    };
  }
  (S.favMarkers || []).forEach((m) => m.remove());
  S.favMarkers = [];
  if (!S.map) return;
  all.forEach((f) => {
    const node = document.createElement('div');
    node.className = 'ndv-fav-pin';
    node.textContent = f.id === 'home' ? '⌂' : f.id === 'work' ? '▣' : '★';
    node.title = f.label;
    node.onclick = (e) => { e.stopPropagation(); S.markerTapAt = Date.now(); showFavEditor(f); };
    S.favMarkers.push(new maplibregl.Marker({ subpixelPositioning: true, element: node, anchor: 'center' }).setLngLat([f.lon ?? f.lng, f.lat]).addTo(S.map));
  });
}

/** Kayıtlı favori için kart: adı değiştir, rota, konumu taşı, sil. */
function showFavEditor(f) {
  const card = el('ndv-pin-card');
  if (!f || !card) return;
  S.pinMarker?.remove();
  S.pinMarker = null;
  const lat = f.lat;
  const lon = f.lon ?? f.lng;
  card.innerHTML = `<small>${f.id === 'home' ? '⌂ Ev' : f.id === 'work' ? '▣ İş' : '★ Favori'}</small><input id="ndv-fav-name" type="text" value="${escapeHtml(f.label)}" aria-label="Favori adı">
    <div class="ndv-pin-row"><button class="go" data-fav-act="route" type="button">Rota</button><button data-fav-act="save" type="button">Kaydet</button><button data-fav-act="move" type="button">Taşı</button><button data-fav-act="del" type="button">Sil</button><button class="x" data-fav-act="close" type="button" aria-label="Kapat">×</button></div>`;
  show('ndv-pin-card', 'flex');
  card.onclick = async (e) => {
    const act = e.target?.dataset?.favAct;
    if (!act) return;
    const name = el('ndv-fav-name')?.value.trim() || f.label;
    if (act === 'close') { closePin(); return; }
    if (act === 'route') { closePin(); await routeTo({ lat, lon, label: name }); return; }
    if (act === 'save') { await setFavoriteLocation({ ...f, label: name }); msg(`${name} güncellendi.`); closePin(); return; }
    if (act === 'del') { await removeFavoriteLocation(f.id); msg(`${f.label} silindi.`); closePin(); return; }
    if (act === 'move') { S.pendingFavorite = f.id; S.pendingFavoriteLabel = name; setFollow(false); closePin(); banner(`"${name}" için haritada yeni noktaya dokunun.`, 6000); }
  };
}

/**
 * Sesli "eve götür": rotayı kurar ve navigasyonu başlatır.
 * @returns {Promise<boolean>} Navigasyon başladı mı
 */
export async function startFavoriteNavigation(id) {
  const f = getFavoriteLocation(id);
  if (!f || !S.map) return false;
  if (S.navActive) cancelRoute();
  const dest = { lat: f.lat, lon: f.lon ?? f.lng, label: f.label ?? (id === 'home' ? 'Ev' : 'İş') };
  await routeTo(dest);
  if (S.dest !== dest) return false;
  startNavigation();
  return true;
}

async function goFavorite(id) {
  try {
    const f = getFavoriteLocation(id);
    if (f) await routeTo({ lat: f.lat, lon: f.lon ?? f.lng, label: f.label ?? (id === 'home' ? 'Ev' : 'İş') });
    else msg(`${id === 'home' ? 'Ev' : 'İş'} konumu ayarlanmadı.`);
  } catch {
    msg('Favori konuma gidilemedi.');
  }
}

function startFavoritePicker(id) {
  if (!S.map) { msg('Harita henüz hazır değil.'); return; }
  S.pendingFavorite = id;
  setFollow(false);
  msg(`${id === 'home' ? 'Ev' : 'İş'} için haritada kaydetmek istediğiniz noktaya dokunun.`);
}

function bindEvents() {
  el('ndv-input')?.addEventListener('input', (e) => search(e.target.value.trim()));
  el('ndv-input')?.addEventListener('focus', (e) => { if (!e.target.value.trim()) showIdleSuggestions(); });
  el('ndv-search-btn')?.addEventListener('click', () => { const q = el('ndv-input')?.value.trim(); if (q) search(q, { explicit: true }); });
  el('ndv-input')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = e.target.value.trim();
    if (q) { e.preventDefault(); search(q, { explicit: true }); }
  });
  el('ndv-clear-search')?.addEventListener('click', () => { const i = el('ndv-input'); if (i) { i.value = ''; i.focus(); } showIdleSuggestions(); });
  el('ndv-follow-btn')?.addEventListener('click', () => setFollow(true));
  el('ndv-sat-btn')?.addEventListener('click', toggleSatellite);
  el('ndv-traffic-btn')?.addEventListener('click', toggleTraffic);
  el('ndv-base-btn')?.addEventListener('click', toggleBaseMap);
  el('ndv-night-btn')?.addEventListener('click', toggleNightMode);
  el('ndv-base-btn')?.classList.toggle('active', getPreferredMapBase() !== 'osm');
  el('ndv-fuel-btn')?.addEventListener('click', toggleFuel);
  el('ndv-add-station-btn')?.addEventListener('click', () => setAddMode(!S.addMode));
  onFuelStationCacheUpdate(() => { if (S.fuelOn) renderFuelMarkers(); });
  onStationEditsChange(hideEditedFuelIcons);
  el('ndv-voice-btn')?.addEventListener('click', () => {
    S.voice = !S.voice;
    el('ndv-voice-btn')?.classList.toggle('off', !S.voice);
    if (el('ndv-voice-btn')) el('ndv-voice-btn').textContent = S.voice ? '🔊' : '🔇';
    if (S.voice) say('Sesli yönlendirme açık.'); else clearSpeechQueue();
  });
  el('ndv-start-btn')?.addEventListener('click', startNavigation);
  el('ndv-cancel-btn')?.addEventListener('click', cancelRoute);
  el('ndv-fullscreen-exit')?.addEventListener('click', () => { if (S.navActive) finishNavigation(false); else setNavFullscreen(false); });
  el('ndv-expand-btn')?.addEventListener('click', () => setNavFullscreen(true));
  el('ndv-offline-btn')?.addEventListener('click', () => { if (S.map) openOfflineRegionPanel(S.map); });
  // Gezinirken tam ekran; navigasyon kendi tam ekranını yönetir.
  onNavFullscreenChange((on) => { if (S.navActive) return; if (on) enterFullscreen(); else exitFullscreen(); });
  onVehicleMarkerChange(() => drawCar(true));
  el('ndv-google-btn')?.addEventListener('click', async () => {
    if (!S.dest) return;
    const ok = await openGoogleMapsNavigation(S.dest.lat, S.dest.lon);
    if (!ok) msg('Google Haritalar açılamadı.');
  });
  document.querySelectorAll('#ndv-shortcuts [data-dest]').forEach((b) => b.addEventListener('click', () => {
    const id = b.getAttribute('data-dest');
    if (id === 'locate') { setFollow(true); const p = S.lastPos || getLastPosition(); if (p && S.map) S.map.easeTo({ center: [p.longitude, p.latitude], zoom: 16.5, duration: 500 }); }
    else void goFavorite(id);
  }));
  document.querySelectorAll('#ndv-set-favorites [data-set-favorite]').forEach((b) => b.addEventListener('click', () => startFavoritePicker(b.getAttribute('data-set-favorite'))));
}

/* ------------------------------------------------------------------ başlatma */

export async function initNavigationDriveView() {
  injectCss();
  const view = ensureLayout();
  if (!view) return;
  bindEvents();
  watchConnection();
  S.favOff?.();
  S.favOff = onFavoritesChange(refreshFavorites);
  refreshFavorites();

  // Önceki oturumun son konumuyla haritayı hemen aç; ilk gerçek konum gelince araç oraya kayar.
  const stored = getStoredPosition();
  if (stored && !S.map && !getLastPosition()) initMap(stored.lat, stored.lon);

  S.posOff?.();
  S.posOff = onPosition(onPositionUpdate);
  void ensureGpsTracking();

  S.liveOff?.();
  S.liveOff = onLiveDataChange(() => {
    const lph = getLatestLitersPerHour();
    const per100 = lph === null ? null : estimateLitersPer100Km(lph, getLivePidValue('0D')?.value ?? S.lastPos?.speedKmh ?? 0);
    setText('ndv-stat-cons', per100 === null ? '--' : per100.toFixed(1)); // dururken L/100 tanımsız
  });

  S.gearOff?.();
  S.gearOff = onGearChange(renderGear);
  setInterval(renderTemp, 5000);
  renderTemp();

  S.camOff?.();
  S.camOff = onCamerasUpdate(drawCameras);
  if (getCachedCameras().length) drawCameras(getCachedCameras());

  clearInterval(S.nightTimer);
  S.nightTimer = setInterval(applyNight, 60000); // güneş batınca/doğunca kendiliğinden değişir
  applyNight();

  clearInterval(S.routeTrafficTimer);
  S.routeTrafficTimer = setInterval(() => void refreshRouteTraffic(), 15000); // süresi dolduysa yeniler

  S.viewOff?.();
  S.viewOff = onViewChange((v) => {
    S.miniClosed = false;
    if (v !== 'navigation-drive') setNavFullscreen(false);
    placeNavigation();
    renderGear(getGearState());
    if (v === 'navigation-drive') requestAnimationFrame(() => S.map?.resize());
  });
  initNavigationPip({
    onPipChange: (inPip) => { S.inPip = inPip; placeNavigation(); },
    onEndRequested: () => { if (S.navActive) finishNavigation(false); },
  });

  const last = getLastPosition();
  if (last) { initMap(last.latitude, last.longitude); onPositionUpdate(last); }
  else {
    setTimeout(() => {
      if (!getLastPosition()) { S.waitingFix = true; msg('GPS konumu bekleniyor…'); }
      if (!S.map) initMap(39, 35);
    }, 2000);
  }
  logInfo('navigation', 'Navigasyon (MapLibre) başlatıldı');
}
