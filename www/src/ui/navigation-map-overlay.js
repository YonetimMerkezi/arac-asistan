/**
 * navigation-map-overlay.js
 * ---------------------------------------------------------------------------
 * Harita üzerindeki iki bağımsız UI parçası: canlı hız/hız-sınırı kartı ve
 * tam ekran geçiş düğmesi.
 *
 * navigation-view.js'ten BİLİNÇLİ olarak ayrıldı (kod standardı: dosya
 * başına maks. 500 satır) - bu ikisi "haritanın üzerinde ne gösterilir"
 * ile ilgilenir, navigation-view.js ise haritanın kendisini/POI'yi yönetir.
 *
 * DÜZELTME (kritik hata): Önceki sürüm tam ekran konumlandırmasını (hız
 * kartının haritanın üzerinde kayan bir overlay olması) SALT CSS'e
 * bırakıyordu - kullanıcı "tam ekranda hızlar görünmüyor" bildirdi. Artık
 * konumlandırma doğrudan JS ile (inline stil) uygulanıyor - CSS
 * kademesi/özgüllüğü belirsizliğine yer bırakmıyor, davranış kesin.
 * ---------------------------------------------------------------------------
 */

import L from 'leaflet';
import { iconMarkup } from './icons.js';
import { getVehicleMarkerShape } from '../core/vehicle-marker-preference.js';
import { onViewChange } from '../core/view-router.js';
import { isNavFullscreen, setNavFullscreen, onNavFullscreenChange } from '../core/nav-fullscreen-state.js';

/** Haritayı tam ekran yapar; görünüm theme.css'teki body.sda-fullscreen-nav kurallarıyla değişir. */
export function bindFullscreenToggle(container, map) {
  const button = container.querySelector('[data-fullscreen-toggle]');
  if (!button) return;

  const applyState = (fullscreen) => {
    document.body.classList.toggle('sda-fullscreen-nav', fullscreen);
    button.innerHTML = iconMarkup(fullscreen ? 'fullscreen-exit' : 'fullscreen', { size: 20 });
    // Leaflet, kapsayıcının boyutu CSS ile değişince bunu kendiliğinden fark etmez.
    requestAnimationFrame(() => map?.invalidateSize());
  };

  button.addEventListener('click', () => setNavFullscreen(!isNavFullscreen()));
  onNavFullscreenChange(applyState);
  // Başka sekmeye geçilince tam ekran kapanır (üst ve alt çubuk gizli kalmasın).
  onViewChange((view) => { if (view !== 'navigation') setNavFullscreen(false); });
}

/**
 * Uydu görünümü düğmesini bağlar - Esri'nin ücretsiz, API anahtarı
 * gerektirmeyen görüntü servisi (yalnızca düğmeye basılınca yüklenir,
 * varsayılan katman hâlâ sokak haritasıdır - gereksiz veri kullanımı olmasın).
 * @param {HTMLElement} container
 * @param {import('leaflet').Map} map
 * @param {import('leaflet').TileLayer} streetLayer - Zaten haritaya eklenmiş sokak katmanı.
 */
export function bindSatelliteToggle(container, map, streetLayer) {
  const satelliteButton = container.querySelector('[data-satellite-toggle]');
  if (!satelliteButton) return;

  const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Kaynak: Esri, Maxar, Earthstar Geographics',
    maxZoom: 19,
  });

  // Hibrit görünüm: uydunun üstüne yol ve yer adı katmanları (Esri referans karoları) bindirilir.
  const esri = (name) => `https://server.arcgisonline.com/ArcGIS/rest/services/${name}/MapServer/tile/{z}/{y}/{x}`;
  const roadsLayer = L.tileLayer(esri('Reference/World_Transportation'), { maxZoom: 19, opacity: 0.95 });
  const placesLayer = L.tileLayer(esri('Reference/World_Boundaries_and_Places'), { maxZoom: 19 });

  let satelliteActive = false;
  satelliteButton.addEventListener('click', () => {
    satelliteActive = !satelliteActive;
    if (satelliteActive) {
      map.removeLayer(streetLayer);
      satelliteLayer.addTo(map);
      roadsLayer.addTo(map);
      placesLayer.addTo(map);
      satelliteButton.innerHTML = iconMarkup('map', { size: 20 });
    } else {
      map.removeLayer(satelliteLayer);
      map.removeLayer(roadsLayer);
      map.removeLayer(placesLayer);
      streetLayer.addTo(map);
      satelliteButton.innerHTML = iconMarkup('satellite', { size: 20 });
    }
  });
}

/**
 * Verilen konuma göre araç işaretçisini oluşturur/günceller - kullanıcının
 * Ayarlar'dan seçtiği şekle (nokta/ok/araba) göre çizilir, ok ve araba
 * şekilleri Google Haritalar'daki gibi araç yönüne göre döner.
 * @param {import('leaflet').Map} map
 * @param {import('leaflet').Marker|null} existingMarker
 * @param {import('../core/gps-tracker.js').LivePosition} position
 * @returns {import('leaflet').Marker}
 */
export function renderVehicleMarker(map, existingMarker, position) {
  const latLng = [position.latitude, position.longitude];
  const heading = position.headingDeg ?? 0;
  const shape = getVehicleMarkerShape();
  const icon = buildVehicleIcon(shape, heading);

  if (!existingMarker) {
    return L.marker(latLng, { icon }).addTo(map);
  }

  existingMarker.setLatLng(latLng);
  existingMarker.setIcon(icon);
  return existingMarker;
}

/**
 * Seçili şekle göre (Google Haritalar'daki gibi yöne dönen) araç
 * işaretçisi ikonu üretir.
 * @param {import('../core/vehicle-marker-preference.js').MarkerShape} shape
 * @param {number} headingDeg
 * @returns {import('leaflet').DivIcon}
 */
function buildVehicleIcon(shape, headingDeg) {
  if (shape === 'dot') {
    return L.divIcon({
      className: 'sda-vehicle-marker',
      html: '<div style="width:14px;height:14px;border-radius:50%;background:#FF8A3D;border:2px solid white;"></div>',
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    });
  }

  if (shape === 'car') {
    return L.divIcon({
      className: 'sda-vehicle-marker',
      html: `<div style="transform:rotate(${headingDeg}deg); transition:transform 200ms linear; filter:drop-shadow(0 1px 3px rgba(0,0,0,0.5));">${iconMarkup('car', { size: 30 })}</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15],
    });
  }

  // 'arrow' (varsayılan, Google Haritalar'ın hareket halindeki oku gibi).
  return L.divIcon({
    className: 'sda-vehicle-marker',
    html: `<div style="width:0; height:0; border-left:9px solid transparent; border-right:9px solid transparent; border-bottom:20px solid var(--sda-accent); transform:rotate(${headingDeg}deg); transition:transform 200ms linear; filter:drop-shadow(0 1px 3px rgba(0,0,0,0.5));"></div>`,
    iconSize: [18, 20],
    iconAnchor: [9, 10],
  });
}
