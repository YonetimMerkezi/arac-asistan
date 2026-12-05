/**
 * route-service.js
 * ---------------------------------------------------------------------------
 * İki nokta arasında araç rotası hesaplar.
 *
 * OSRM'in halka açık demo sunucusunu kullanır (project.osrm.org). Bu bir
 * ücretsiz/topluluk servisidir - üretimde yoğun kullanım için kendi OSRM
 * sunucusu barındırmak gerekebilir (bkz. PLAN.md notu). "Beni eve götür"
 * gibi komutlar bu servisi kullanır.
 * ---------------------------------------------------------------------------
 */

import { logWarn } from '../core/logger.js';
import { saveRouteCache, getCachedRoute } from './route-cache.js';
import { hasTomTom } from './tomtom-places.js';
import { tomtomRoutes } from './tomtom-routing.js';

/** @type {string} OSRM halka açık sunucusu (yalnızca "driving" profili). */
const DEFAULT_OSRM_ENDPOINT = 'https://router.project-osrm.org/route/v1/driving';
/** Yedek: OpenStreetMap Vakfı'nın OSRM örneği (demo sunucudan genelde daha kararlı). */
const BACKUP_OSRM_ENDPOINT = 'https://routing.openstreetmap.de/routed-car/route/v1/driving';
const ROUTE_TIMEOUT_MS = 9000;
let osrmEndpoint = BACKUP_OSRM_ENDPOINT;

/**
 * Rota isteğini sırayla tüm sunuculara dener (her biri zaman aşımlı); ilk başarılı yanıtı döner.
 * @param {string} suffix - "{lon},{lat};{lon},{lat}?..." kısmı.
 * @returns {Promise<any|null>}
 */
async function fetchRouteJson(suffix, { race = false } = {}) {
  const endpoints = [...new Set([osrmEndpoint, BACKUP_OSRM_ENDPOINT, DEFAULT_OSRM_ENDPOINT])];
  if (race) {
    // Acil durum (yeniden rota): tüm sunucuları AYNI ANDA sorgula, ilk başarılı yanıt kazanır; yavaş/ölü sunucu beklenmez.
    const controllers = endpoints.map(() => new AbortController());
    const attempts = endpoints.map(async (endpoint, i) => {
      const timer = setTimeout(() => controllers[i].abort(), 6000);
      try {
        const response = await fetch(`${endpoint}/${suffix}`, { signal: controllers[i].signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!data?.routes?.length) throw new Error('rota yok');
        return data;
      } finally {
        clearTimeout(timer);
      }
    });
    try {
      const data = await Promise.any(attempts);
      controllers.forEach((c) => c.abort());
      return data;
    } catch (error) {
      logWarn('route-service', 'Hızlı rota isteği hiçbir sunucudan alınamadı', error);
      return null;
    }
  }
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROUTE_TIMEOUT_MS);
    try {
      const response = await fetch(`${endpoint}/${suffix}`, { signal: controller.signal });
      if (!response.ok) {
        logWarn('route-service', `Rota sunucusu yanıtı başarısız (${endpoint}): HTTP ${response.status}`);
        continue;
      }
      const data = await response.json();
      if (data?.routes?.length) return data;
    } catch (error) {
      logWarn('route-service', `Rota sunucusuna ulaşılamadı: ${endpoint}`, error);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export function setRouteServiceEndpoint(endpoint) {
  const clean = String(endpoint || '').replace(/\/$/, '');
  if (clean) osrmEndpoint = clean.endsWith('/route/v1/driving') ? clean : `${clean}/route/v1/driving`;
}

export function getRouteServiceEndpoint() {
  return osrmEndpoint;
}

/**
 * @typedef {Object} RouteStep
 * @property {string} instruction - Türkçeye çevrilmiş kısa yön talimatı (ör. "Sağa dönün").
 * @property {number} distanceMeters - Bu adımın kapladığı mesafe.
 * @property {[number, number]} location - [lat, lon] - talimatın uygulanacağı nokta.
 */

/**
 * @typedef {Object} RouteResult
 * @property {[number, number][]} coordinates - [lat, lon] çiftleri (Leaflet formatında).
 * @property {number} distanceKm
 * @property {number} durationMinutes
 * @property {RouteStep[]} steps - Sesli yönlendirme için dönüş talimatları.
 */

/**
 * Birden fazla nokta (ör. haritaya dokunularak eklenen duraklar) üzerinden
 * SIRAYLA geçen tek bir rota getirir. Alternatifler istenmez (OSRM, 2'den
 * fazla nokta olunca alternatifleri güvenilir desteklemiyor).
 * @param {{lat: number, lon: number}[]} waypoints - En az 2 nokta gerekir.
 * @returns {Promise<RouteResult|null>}
 */
export async function getMultiPointRoute(waypoints) {
  if (waypoints.length < 2) return null;

  const coords = waypoints.map((w) => `${w.lon},${w.lat}`).join(';');
  try {
    const data = await fetchRouteJson(`${coords}?overview=full&geometries=geojson&steps=true`);
    const route = data?.routes?.[0];
    if (!route) return null;

    return parseRoute(route);
  } catch (error) {
    logWarn('route-service', 'Çok noktalı rota alınamadı (muhtemelen internet yok)', error);
    return null;
  }
}

/**
 * İki nokta arasında sürüş rotası (ve varsa alternatifleri) getirir.
 * @param {{lat: number, lon: number}} from
 * @param {{lat: number, lon: number}} to
 * @returns {Promise<RouteResult[]|null>} İlk eleman EN İYİ rota - boşsa null.
 */
export async function getDrivingRoute(from, to, options = {}) {
  try {
    const runOsrm = async () => {
      const via = options.via ?? [];
      const coords = [from, ...via, to].map((p) => `${p.lon},${p.lat}`).join(';');
      const data = await fetchRouteJson(`${coords}`
        + `?overview=full&geometries=geojson&alternatives=${options.fast || via.length ? 'false' : 'true'}&steps=true`, { race: options.fast === true });
      const routes = data?.routes ?? [];
      return routes.length ? routes.map((r) => parseRoute(r, options.pass ?? [])) : null;
    };
    // Hızlı yeniden rotada OSRM da hemen başlar (TomTom gecikirse beklenmez); normal rotada yalnızca TomTom başarısızsa.
    const osrmEarly = options.fast ? runOsrm() : null;

    let parsedRoutes = null;
    let shortP = null;
    if (hasTomTom()) {
      // TomTom (trafik, hız limiti, şerit, yol adı) tercih edilir; hızlı yeniden rotada en çok 3,5 sn beklenir, sonra OSRM'e düşülür.
      const tt = tomtomRoutes(from, to, { alternatives: options.fast !== true, via: options.via ?? [], optimize: options.optimize === true, pass: options.pass ?? [] });
      // Normal rotada ayrıca "en kısa" rota da istenir (en hızlıdan belirgin kısaysa üçüncü seçenek olarak eklenir).
      shortP = !options.fast && !(options.via ?? []).length ? tomtomRoutes(from, to, { alternatives: false, routeType: 'shortest' }) : null;
      parsedRoutes = options.fast
        ? await Promise.race([tt, new Promise((resolve) => setTimeout(() => resolve(null), 3500))])
        : await tt;
    }
    if (parsedRoutes?.length && !options.fast && hasTomTom()) {
      const shortRoutes = await shortP;
      const sh = shortRoutes?.[0];
      const minKm = Math.min(...parsedRoutes.map((r) => r.distanceKm));
      if (sh && sh.distanceKm < minKm - 0.1) { sh.tag = 'En kısa'; parsedRoutes = [...parsedRoutes.slice(0, 2), sh]; }
    }
    if (!parsedRoutes?.length) parsedRoutes = await (osrmEarly ?? runOsrm());
    if (!parsedRoutes?.length) return null;
    osrmEarly?.catch(() => {}); // kullanılmayan OSRM isteğinin hatası sessizce yutulur

    if (options.cache !== false) {
      await saveRouteCache({ lat: to.lat, lon: to.lon, label: options.destinationLabel ?? '' }, parsedRoutes[0]);
    }
    return parsedRoutes;
  } catch (error) {
    logWarn('route-service', 'Rota alınamadı (muhtemelen internet yok)', error);
    return null;
  }
}

/**
 * OSRM'in tek bir rota nesnesini uygulamanın kullandığı biçime çevirir.
 * @param {Object} osrmRoute
 * @returns {RouteResult}
 */
function parseRoute(osrmRoute, pass = []) {
  const legs = osrmRoute.legs ?? [];
  const steps = legs
    .flatMap((leg, li) => (leg.steps ?? []).map((step) => ({ step, mid: li < legs.length - 1 && step.maneuver.type === 'arrive', legIndex: li })))
    .map(({ step, mid, legIndex }) => ({
      instruction: mid ? (pass[legIndex] ? null : 'Durağa ulaştınız') : translateManeuver(step.maneuver),
      distanceMeters: step.distance,
      name: step.name || '',
      exit: step.maneuver.exit ?? null,
      location: [step.maneuver.location[1], step.maneuver.location[0]],
    }))
    .filter((step) => step.instruction !== null);

  return {
    // GeoJSON [lon, lat] sırasındadır - Leaflet [lat, lon] bekler, çeviriyoruz.
    coordinates: osrmRoute.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
    distanceKm: osrmRoute.distance / 1000,
    durationMinutes: osrmRoute.duration / 60,
    steps,
  };
}

/** @type {Record<string, string>} OSRM manevra tipi -> Türkçe fiil. */
const MANEUVER_VERBS = {
  turn: 'dönün',
  'new name': 'yolda devam edin',
  depart: 'yola çıkın',
  arrive: 'hedefe ulaştınız',
  merge: 'yola katılın',
  'on ramp': 'rampaya girin',
  'off ramp': 'rampadan çıkın',
  fork: 'ayrımda ilerleyin',
  'end of road': 'yol sonunda dönün',
  roundabout: 'kavşağa girin',
  rotary: 'kavşağa girin',
  continue: 'devam edin',
};

/** @type {Record<string, string>} OSRM yön (modifier) -> Türkçe. */
const MANEUVER_DIRECTIONS = {
  left: 'sola',
  right: 'sağa',
  'slight left': 'hafif sola',
  'slight right': 'hafif sağa',
  'sharp left': 'keskin sola',
  'sharp right': 'keskin sağa',
  straight: 'düz',
  uturn: 'U dönüşü yapıp geri',
};

/**
 * OSRM'in maneuver nesnesini kısa bir Türkçe sesli talimata çevirir.
 * @param {{type: string, modifier?: string}} maneuver
 * @returns {string|null} Seslendirilecek değilse (ör. çok küçük ara adımlar) null.
 */
function translateManeuver(maneuver) {
  const verb = MANEUVER_VERBS[maneuver.type];
  if (!verb) return null;

  if (maneuver.type === 'depart' || maneuver.type === 'arrive') {
    return verb.charAt(0).toUpperCase() + verb.slice(1);
  }

  const direction = maneuver.modifier ? MANEUVER_DIRECTIONS[maneuver.modifier] : null;
  return direction ? `${direction.charAt(0).toUpperCase() + direction.slice(1)} ${verb}` : null;
}


/**
 * İnternet yoksa daha önce kaydedilmiş hedef rotasını döndürür.
 * Kaydedilmiş rota yoksa null döner; uygulama bunu kullanıcıya açıkça bildirir.
 */
export async function getCachedDrivingRoute(to) {
  const cached = await getCachedRoute(to);
  return cached ? [cached] : null;
}
