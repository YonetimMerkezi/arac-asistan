/**
 * settings-preferences-panel.js
 * ---------------------------------------------------------------------------
 * Ayarlar ekranındaki basit tercih anahtarları: Otomatik Bağlantı (arka
 * plan servisi), Ekran Açık Kalsın, ve sesli asistanın kullanacağı isim.
 *
 * settings-view.js'ten BİLİNÇLİ olarak ayrıldı (kod standardı: dosya başına
 * maks. 500 satır) - bu üçü birbirinden bağımsız, küçük, tekrar eden bir
 * "anahtar/metin alanı" deseni paylaşıyor.
 * ---------------------------------------------------------------------------
 */

import { setSwitch } from './settings-ui.js';
import {
  isBackgroundServiceEnabled,
  startBackgroundService,
  stopBackgroundService,
  setBootNotificationEnabled,
  isBootNotificationEnabled,
} from '../core/background-service.js';
import { isKeepAwakeEnabled, setKeepAwakeEnabled } from '../core/keep-awake.js';
import { getOwnerName, setOwnerName } from '../core/owner-name-store.js';
import { getVehicleMarker, setVehicleMarker } from '../core/vehicle-marker-preference.js';
import { VEHICLE_COLORS, VEHICLE_SHAPES, drawVehicle } from '../maps/vehicle-3d.js';

/**
 * @param {HTMLElement} container
 */
export function bindBackgroundServiceToggle(container) {
  const button = container.querySelector('[data-bg-service-toggle]');
  if (!button) return;

  const updateLabel = (enabled) => setSwitch(button, enabled);

  void isBackgroundServiceEnabled().then(updateLabel);

  button.addEventListener('click', async () => {
    const currentlyEnabled = await isBackgroundServiceEnabled();
    if (currentlyEnabled) {
      await stopBackgroundService();
      updateLabel(false);
    } else {
      const started = await startBackgroundService();
      updateLabel(started);
    }
  });
}

/**
 * @param {HTMLElement} container
 */
export function bindKeepAwakeToggle(container) {
  const button = container.querySelector('[data-keep-awake-toggle]');
  if (!button) return;

  const updateLabel = (enabled) => setSwitch(button, enabled);

  updateLabel(isKeepAwakeEnabled());

  button.addEventListener('click', async () => {
    const next = !isKeepAwakeEnabled();
    await setKeepAwakeEnabled(next);
    updateLabel(next);
  });
}

/**
 * @param {HTMLElement} container
 */
export function bindOwnerNameInput(container) {
  const input = container.querySelector('[data-owner-name-input]');
  if (!input) return;

  input.value = getOwnerName();

  // Her tuş vuruşunda değil, alandan çıkınca (blur) kaydedilir - gereksiz
  // yazma işlemini önler.
  input.addEventListener('blur', () => {
    void setOwnerName(input.value);
  });
}

/**
 * Telefon açılışında "bağlanmak için dokun" bildirimi anahtarını bağlar.
 * DÜRÜSTLÜK: Bu, tam sessiz/görünmez otomatik başlatma DEĞİLDİR (Android
 * kısıtlamaları nedeniyle güvenilir şekilde yapılamıyor) - açılışta tek
 * dokunuşla açılan bir bildirim gösterir.
 * @param {HTMLElement} container
 */
export function bindBootNotificationToggle(container) {
  const button = container.querySelector('[data-boot-notification-toggle]');
  if (!button) return;

  const updateLabel = (enabled) => setSwitch(button, enabled);

  void isBootNotificationEnabled().then(updateLabel);

  button.addEventListener('click', async () => {
    const current = await isBootNotificationEnabled();
    const next = !current;
    await setBootNotificationEnabled(next);
    updateLabel(next);
  });
}

/** Haritadaki araç göstergesi: şekiller seçili renkle, haritadaki gibi 3B çizilir. */
export function vehicleMarkerMarkup() {
  return `
    <div class="sda-car-shapes">${VEHICLE_SHAPES.map(([key, label]) => `
      <button type="button" data-marker-shape="${key}" aria-pressed="false"><canvas width="216" height="162"></canvas><span>${label}</span></button>`).join('')}
    </div>
    <div class="sda-car-colors">${VEHICLE_COLORS.map(([key, label, hex]) => `
      <button type="button" data-marker-color="${key}" aria-label="${label}" aria-pressed="false" style="--c:${hex}"></button>`).join('')}
    </div>`;
}

/** @param {HTMLElement} container */
export function bindVehicleMarkerSelector(container) {
  const shapes = [...container.querySelectorAll('[data-marker-shape]')];
  const colors = [...container.querySelectorAll('[data-marker-color]')];
  if (!shapes.length) return;
  let drawnColor = null;
  const sync = () => {
    const { shape, color } = getVehicleMarker();
    shapes.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.markerShape === shape)));
    colors.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.markerColor === color)));
    if (drawnColor === null || drawnColor === color) return;
    drawnColor = color;
    shapes.forEach((b) => drawVehicle(b.querySelector('canvas'), { shape: b.dataset.markerShape, color, pitch: 62, bearing: b.dataset.markerShape === 'arrow' ? -20 : 145, zoom: 1.25, ground: false }));
  };
  shapes.forEach((b) => b.addEventListener('click', () => { void setVehicleMarker({ shape: b.dataset.markerShape }); sync(); }));
  colors.forEach((b) => b.addEventListener('click', () => { void setVehicleMarker({ color: b.dataset.markerColor }); sync(); }));
  sync();
  // Önizlemeler ancak bölüm ekrana gelince çizilir; açılışı bekletmez.
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    observer.disconnect();
    drawnColor = '';
    sync();
  });
  observer.observe(shapes[0]);
}
