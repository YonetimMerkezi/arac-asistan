/**
 * outside-temp.js
 * Araçtan dış hava sıcaklığı (OBD 46). Panelde gösterge olmasa da navigasyon ve yolculuk kaydı için dakikada bir
 * okunur; araç bu değeri vermiyorsa hiçbir yerde gösterilmez.
 */

import { queryPid } from '../obd/elm327.js';
import { getState as getBluetoothState } from '../bluetooth/bluetooth-manager.js';
import { getEcuStatus } from '../obd/ecu-connection-store.js';
import { getVehicleInfo } from './vehicle-info-store.js';
import { onLiveDataChange, setLivePidValue } from './vehicle-live-data-store.js';
import { getUnits } from './units-store.js';
import { formatTemperature } from './unit-conversion.js';
import { logWarn } from './logger.js';

const PID = '46';
const READ_EVERY_MS = 60000;
const CHECK_MS = 5000;
/** Bu süre yeni değer gelmezse eski sıcaklık gösterilmez. */
const STALE_MS = 5 * 60 * 1000;

let last = null;
let askedAt = 0;
let started = false;

/** @returns {number|null} °C */
export const getOutsideTemp = () => (last && Date.now() - last.at < STALE_MS ? last.value : null);

/** Kullanıcının birimiyle "12 °C". @param {number} celsius */
export function formatOutsideTemp(celsius) {
  const { value, unit } = formatTemperature(celsius, getUnits().temperature);
  return `${Math.round(value)} ${unit}`;
}

async function read() {
  if (getBluetoothState().status !== 'connected' || getEcuStatus().status !== 'connected') return;
  const supported = getVehicleInfo().supportedPids ?? [];
  if (supported.length && !supported.includes(PID)) return;
  if (Date.now() - askedAt < (getOutsideTemp() === null ? CHECK_MS * 2 : READ_EVERY_MS)) return;
  askedAt = Date.now();
  try {
    const result = await queryPid(PID);
    if (result) setLivePidValue(PID, result.value, result.unit);
  } catch (error) {
    logWarn('outside-temp', 'Dış sıcaklık okunamadı', error);
  }
}

export function initOutsideTemp() {
  if (started) return;
  started = true;
  onLiveDataChange((pid, entry) => {
    if (pid === PID && Number.isFinite(entry.value)) last = { value: entry.value, at: entry.updatedAt };
  });
  setInterval(() => void read(), CHECK_MS);
}
