/**
 * night-style.js
 * ---------------------------------------------------------------------------
 * Haritanın gece görünümü. Stil yeniden yüklenmez: açık olan stilin (vektör, çevrimdışı ya da raster) katman
 * renkleri koyulaştırılır, gündüze dönünce eski değerler geri konur. Rota, trafik ve işaret katmanları değişmez.
 * ---------------------------------------------------------------------------
 */

const RAD = Math.PI / 180;
/** Güneş ufkun bu kadar (derece) altına inince gece sayılır (alacakaranlıkta erken kararmasın). */
const NIGHT_ELEVATION = -2;

/** Verilen yerde şu an gece mi? Güneşin yüksekliği yaklaşık hesaplanır (birkaç dakikalık sapma önemsizdir). */
export function isNightAt(lat, lon, date = new Date()) {
  const day = date.getTime() / 86400000 - 10957.5; // 2000-01-01 12:00 UTC'den bu yana gün
  const meanAnomaly = (357.529 + 0.98560028 * day) * RAD;
  const meanLongitude = 280.459 + 0.98564736 * day;
  const ecliptic = (meanLongitude + 1.915 * Math.sin(meanAnomaly) + 0.02 * Math.sin(2 * meanAnomaly)) * RAD;
  const tilt = 23.439 * RAD;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
  const rightAscension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic));
  const siderealDeg = 280.46061837 + 360.98564736629 * day + lon;
  const hourAngle = siderealDeg * RAD - rightAscension;
  const elevation = Math.asin(Math.sin(lat * RAD) * Math.sin(declination) + Math.cos(lat * RAD) * Math.cos(declination) * Math.cos(hourAngle));
  return elevation / RAD < NIGHT_ELEVATION;
}

const OWN = new Set(['alt-routes-line', 'route-casing', 'route-line', 'route-traffic-line', 'traffic-flow-layer']);

function roadColor(id) {
  if (/casing/.test(id)) return '#0c111a';
  if (/rail|ferry|transit/.test(id)) return '#2b3445';
  if (/motorway|trunk/.test(id)) return '#8c7040';
  if (/primary|secondary|tertiary/.test(id)) return '#5f6b85';
  return '#3b465c';
}

/** Katmanın gece değerleri: {özellik: değer}. */
function nightPaint(layer) {
  const { id, type } = layer;
  const source = layer['source-layer'] ?? '';
  if (type === 'background') return { 'background-color': '#141a26' };
  if (type === 'raster') return { 'raster-brightness-max': id === 'sat-layer' ? 0.65 : 0.45, 'raster-saturation': id === 'sat-layer' ? -0.2 : -0.45 };
  if (type === 'symbol') {
    if (/shield/.test(id)) return {}; // yol numarası beyaz levhanın üstünde: koyu yazı kalır
    return { 'text-color': '#c9d3e4', 'text-halo-color': '#0d121c' };
  }
  if (type === 'fill-extrusion') return { 'fill-extrusion-color': '#273044' };
  if (type === 'line') {
    if (source === 'transportation' || /road|bridge|tunnel|highway/.test(id)) return { 'line-color': roadColor(id) };
    if (source === 'waterway' || /water/.test(id)) return { 'line-color': '#1d4466' };
    return { 'line-color': '#333d52' };
  }
  if (type === 'fill') {
    let color = '#1a2130';
    if (source === 'water' || /water/.test(id)) color = '#0d2a45';
    else if (/park|wood|forest|grass|landcover/.test(`${source} ${id}`)) color = '#16281f';
    else if (/building/.test(id)) color = '#222a3a';
    else if (source === 'transportation') color = '#2b3447';
    // Desenli dolgular (ör. sulak alan) renkle değişmez: soluklaştırılır.
    return { 'fill-color': color, 'fill-outline-color': color, ...(layer.paint?.['fill-pattern'] ? { 'fill-opacity': 0.15 } : {}) };
  }
  return {};
}

/** Harita -> gündüz değerleri ("katman özellik" -> değer). */
const daytime = new WeakMap();

/** Stil yeniden yüklenince katmanlar sıfırdan gelir: saklanan gündüz değerleri geçersizdir. */
export const forgetDayColors = (map) => { daytime.delete(map); };

/** @param {import('maplibre-gl').Map} map @param {boolean} night */
export function applyNightColors(map, night) {
  const saved = daytime.get(map) ?? new Map();
  if (!night) {
    for (const [key, value] of saved) {
      const [id, property] = key.split('|');
      if (map.getLayer(id)) map.setPaintProperty(id, property, value);
    }
    daytime.delete(map);
    return;
  }
  daytime.set(map, saved);
  for (const layer of map.getStyle()?.layers ?? []) {
    if (OWN.has(layer.id)) continue;
    for (const [property, value] of Object.entries(nightPaint(layer))) {
      const key = `${layer.id}|${property}`;
      if (saved.has(key)) continue; // zaten gece
      saved.set(key, map.getPaintProperty(layer.id, property));
      map.setPaintProperty(layer.id, property, value);
    }
  }
}
