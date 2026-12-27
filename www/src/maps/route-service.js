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

import { logInfo, logWarn } from '../core/logger.js';
import { saveRouteCache, getCachedRoute } from './route-cache.js';
import { hasTomTom } from './tomtom-places.js';
import { tomtomRoutes } from './tomtom-routing.js';
import { googleRoutes, hasGoogleRoutes } from './google-routes.js';
import { shortenWithOsm } from './route-merge.js';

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
 * İki nokta arasında sürüş rotası (ve varsa alternatifleri) getirir.
 *
 * Kaynak sırası: Google Routes (Google anahtarı varsa: Google Haritalar'ın yol ağı, yeni yollar, canlı trafik)
 * -> TomTom (anahtarı varsa: trafik, hız limiti, şerit) -> OSRM (OpenStreetMap). Biri yanıt vermezse sıradaki.
 * Google/TomTom rotası, onlarda olmayan yeni yol ve kavşaklar için OpenStreetMap ile tamamlanır (route-merge.js).
 *
 * @param {{lat: number, lon: number}} from
 * @param {{lat: number, lon: number}} to
 * @param {{via?: Array, pass?: boolean[], optimize?: boolean, fast?: boolean, cache?: boolean, destinationLabel?: string,
 *   heading?: number|null}} [options] - heading: aracın gidiş yönü (derece, biliniyorsa). Tüm kaynaklara iletilir:
 *   rota aracın baktığı yönden başlar; bölünmüş yolda karşı şeritten başlayıp gereksiz U dönüşü istenmez.
 * @returns {Promise<RouteResult[]|null>} İlk eleman EN İYİ rota - boşsa null.
 */
export async function getDrivingRoute(from, to, options = {}) {
  try {
    const via = options.via ?? [];
    const pass = options.pass ?? [];
    const heading = Number.isFinite(options.heading) ? ((options.heading % 360) + 360) % 360 : null;
    const fast = options.fast === true;
    const capFast = (promise) => (fast ? Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), 3500))]) : promise);

    const runOsrm = async () => {
      const points = [from, ...via, to];
      const coords = points.map((p) => `${p.lon},${p.lat}`).join(';');
      const base = `${coords}?overview=full&geometries=geojson&alternatives=${fast || via.length ? 'false' : 'true'}&steps=true`;
      // Yön kısıtı (±60°) yol ağında karşılık bulamazsa OSRM rota vermez: o zaman kısıtsız tekrar denenir.
      const bearings = heading !== null ? `&bearings=${Math.round(heading)},60${';'.repeat(points.length - 1)}` : '';
      let data = await fetchRouteJson(base + bearings, { race: fast });
      if (!data?.routes?.length && bearings) data = await fetchRouteJson(base, { race: fast });
      const routes = data?.routes ?? [];
      return routes.length ? routes.map((r) => parseRoute(r, pass)) : null;
    };
    // OSRM her zaman birlikte başlar: diğer kaynaklar yanıt vermezse yedek, verirse eksik yolları tamamlamak için.
    const osrmEarly = runOsrm();
    osrmEarly.catch(() => {}); // kullanılmazsa hatası sessizce yutulur

    let parsedRoutes = null;
    if (hasGoogleRoutes()) {
      parsedRoutes = await capFast(googleRoutes(from, to, { alternatives: !fast, via, pass, optimize: options.optimize === true, heading }));
    }
    if (!parsedRoutes?.length && hasTomTom() && !(fast && hasGoogleRoutes())) {
      // TomTom (trafik, hız limiti, şerit, yol adı); hızlı yeniden rotada en çok 3,5 sn beklenir, sonra OSRM'e düşülür.
      const tt = tomtomRoutes(from, to, { alternatives: !fast, via, optimize: options.optimize === true, pass, heading });
      // Normal rotada ayrıca "en kısa" rota da istenir (en hızlıdan belirgin kısaysa üçüncü seçenek olarak eklenir).
      const shortP = !fast && !via.length ? tomtomRoutes(from, to, { alternatives: false, routeType: 'shortest', heading }) : null;
      parsedRoutes = await capFast(tt);
      if (parsedRoutes?.length && shortP) {
        const sh = (await shortP)?.[0];
        const minKm = Math.min(...parsedRoutes.map((r) => r.distanceKm));
        if (sh && sh.distanceKm < minKm - 0.1) { sh.tag = 'En kısa'; parsedRoutes = [...parsedRoutes.slice(0, 2), sh]; }
      }
    }
    if (!parsedRoutes?.length) parsedRoutes = await osrmEarly;
    if (!parsedRoutes?.length) return null;
    // Durak varken rota bölümleri durağı atlayabileceğinden birleştirme yapılmaz.
    // Google rotasına dokunulmaz (yol ağı günceldir, Google Haritalar'la aynı kalsın): OpenStreetMap ile ekleme ve
    // "en yakın" sıralaması yalnızca diğer kaynaklarda uygulanır.
    const fromGoogle = parsedRoutes[0].source === 'google';
    if (parsedRoutes[0].source && !fromGoogle && !via.length) {
      const osm = await Promise.race([osrmEarly, new Promise((resolve) => setTimeout(() => resolve(null), fast ? 2500 : 6000))]).catch(() => null);
      if (osm?.length) parsedRoutes = fast ? [shortenWithOsm(parsedRoutes[0], osm[0]).route] : mergeSources(parsedRoutes, osm);
    }
    if (!fast && !fromGoogle) parsedRoutes = nearestFirst(parsedRoutes);

    if (options.cache !== false) {
      await saveRouteCache({ lat: to.lat, lon: to.lon, label: options.destinationLabel ?? '' }, parsedRoutes[0]);
    }
    return parsedRoutes;
  } catch (error) {
    logWarn('route-service', 'Rota alınamadı (muhtemelen internet yok)', error);
    return null;
  }
}

/** En yakın yol: en hızlıdan bu orandan fazla yavaş olmayan rotaların en kısası öne alınır. */
const NEAREST_MAX_SLOWER = 1.05;
/** Daha yavaş rota ancak en az bu kadar (km) kısaysa öne geçer. */
const NEAREST_MIN_GAIN_KM = 0.5;
const MAX_CHOICES = 3;

function nearestFirst(routes) {
  const fastest = routes.reduce((a, b) => (b.durationMinutes < a.durationMinutes ? b : a));
  const shortest = routes.filter((r) => r.durationMinutes <= fastest.durationMinutes * NEAREST_MAX_SLOWER + 1).reduce((a, b) => (b.distanceKm < a.distanceKm ? b : a));
  const best = fastest.distanceKm - shortest.distanceKm >= NEAREST_MIN_GAIN_KM ? shortest : fastest;
  return [best, ...routes.filter((r) => r !== best)];
}

/** Servis rotalarını OpenStreetMap ile kısaltır; kısalan rotanın özgün hâli de seçenek olarak kalır. */
function mergeSources(routes, osm) {
  const merged = routes.map((route) => shortenWithOsm(route, osm[0]));
  const saved = merged[0].savedM;
  if (saved) logInfo('route-service', `Rota OpenStreetMap yollarıyla ${Math.round(saved)} m kısaldı`);
  const choices = [];
  for (const route of [...merged.map((m) => m.route), ...(saved ? [{ ...routes[0], tag: 'Eski yoldan' }] : [])]) {
    const same = choices.some((c) => Math.abs(c.distanceKm - route.distanceKm) < 0.15 && Math.abs(c.durationMinutes - route.durationMinutes) < 1);
    if (!same && choices.length < MAX_CHOICES) choices.push(route);
  }
  return choices;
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
      instruction: mid ? (pass[legIndex] ? null : 'Durağa ulaştınız') : translateManeuver(step.maneuver, step.maneuver.exit),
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
    times: cumulativeTimes(legs),
  };
}

/** Başlangıçtan mesafe (m) -> süre (sn). */
function cumulativeTimes(legs) {
  const times = [{ at: 0, sec: 0 }];
  for (const step of legs.flatMap((leg) => leg.steps ?? [])) {
    const last = times[times.length - 1];
    if (step.distance > 0) times.push({ at: last.at + step.distance, sec: last.sec + step.duration });
  }
  return times;
}

/** @type {Record<string, string>} OSRM yön (modifier) -> Türkçe. */
const MANEUVER_DIRECTIONS = {
  left: 'sola',
  right: 'sağa',
  'slight left': 'hafif sola',
  'slight right': 'hafif sağa',
  'sharp left': 'keskin sola',
  'sharp right': 'keskin sağa',
};

const capitalize = (s) => s.charAt(0).toLocaleUpperCase('tr-TR') + s.slice(1);

/**
 * OSRM'in maneuver nesnesini kısa bir Türkçe sesli talimata çevirir. Talimat metni Google/TomTom kaynaklarıyla
 * aynı kalıptadır (ok simgesi metinden seçilir). Eskiden "Düz dönün", "Sağa yolda devam edin" gibi bozuk
 * cümleler çıkıyor, yönsüz "yola katılın"/kavşak adımları ise hiç söylenmiyordu.
 * @param {{type: string, modifier?: string}} maneuver
 * @param {number|null} [exit] - Kavşak çıkış numarası.
 * @returns {string|null} Gerçek bir manevra değilse (ör. yalnızca yol adı değişti) null.
 */
export function translateManeuver(maneuver, exit = null) {
  const type = maneuver?.type;
  const mod = maneuver?.modifier;
  const dir = mod ? MANEUVER_DIRECTIONS[mod] : null;
  switch (type) {
    case 'depart': return 'Yola çıkın';
    case 'arrive': return 'Hedefe ulaştınız';
    case 'turn':
    case 'end of road':
      if (mod === 'uturn') return 'U dönüşü yapın';
      if (!dir) return mod === 'straight' ? 'Düz devam edin' : null;
      return type === 'end of road' ? `Yol sonunda ${dir} dönün` : `${capitalize(dir)} dönün`;
    case 'new name':
    case 'continue':
      // Yalnızca yol adı değişti / düz devam: manevra değil. Belirgin yön değişimi varsa bildirilir.
      if (mod === 'uturn') return 'U dönüşü yapın';
      return dir && !dir.startsWith('hafif') ? `${capitalize(dir)} devam edin` : null;
    case 'merge': return 'Yola katılın';
    case 'on ramp': return dir ? `${capitalize(dir.startsWith('hafif') ? dir : `hafif ${dir.replace('keskin ', '')}`)}, rampaya girin` : 'Rampaya girin';
    case 'off ramp': return dir ? `${capitalize(dir.startsWith('hafif') ? dir : `hafif ${dir.replace('keskin ', '')}`)}, çıkıştan çıkın` : 'Çıkıştan çıkın';
    case 'fork': return dir ? `Ayrımda ${dir.startsWith('hafif') ? dir : `hafif ${dir.replace('keskin ', '')}`} devam edin` : 'Ayrımda devam edin';
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn':
      return Number.isFinite(exit) && exit > 0 ? `Kavşakta ${exit}. çıkıştan çıkın` : 'Kavşağa girin';
    default: return null;
  }
}


/**
 * İnternet yoksa daha önce kaydedilmiş hedef rotasını döndürür.
 * Kaydedilmiş rota yoksa null döner; uygulama bunu kullanıcıya açıkça bildirir.
 */
export async function getCachedDrivingRoute(to) {
  const cached = await getCachedRoute(to);
  return cached ? [cached] : null;
}
