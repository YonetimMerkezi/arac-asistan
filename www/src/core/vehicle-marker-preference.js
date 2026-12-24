/**
 * vehicle-marker-preference.js
 * Haritadaki araç göstergesinin şekli ve rengi (kalıcı).
 */

import { Preferences } from '@capacitor/preferences';
import { VEHICLE_COLORS, VEHICLE_SHAPES } from '../maps/vehicle-3d.js';
import { logWarn } from './logger.js';

const KEYS = { shape: 'sda_vehicle_marker_shape', color: 'sda_vehicle_marker_color' };

/** @typedef {{shape: string, color: string}} VehicleMarker */
/** @type {VehicleMarker} */
let marker = { shape: 'sedan', color: 'red' };

/** @type {Set<(marker: VehicleMarker) => void>} */
const listeners = new Set();

/** @param {(marker: VehicleMarker) => void} callback */
export function onVehicleMarkerChange(callback) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

export async function initVehicleMarkerPreference() {
  try {
    const [shape, color] = await Promise.all([KEYS.shape, KEYS.color].map(async (key) => (await Preferences.get({ key })).value));
    const saved = shape === 'car' ? 'sedan' : shape; // eski sürümdeki "Araba"
    if (VEHICLE_SHAPES.some(([key]) => key === saved)) marker.shape = saved;
    if (VEHICLE_COLORS.some(([key]) => key === color)) marker.color = color;
  } catch (error) {
    logWarn('vehicle-marker-preference', 'Tercih okunamadı, varsayılan kullanılıyor', error);
  }
}

export const getVehicleMarker = () => ({ ...marker });

/** @param {Partial<VehicleMarker>} partial */
export async function setVehicleMarker(partial) {
  marker = { ...marker, ...partial };
  listeners.forEach((fn) => fn(getVehicleMarker()));
  await Promise.all(Object.entries(partial).map(([name, value]) => Preferences.set({ key: KEYS[name], value })));
}
