/**
 * instant-consumption.js
 * ---------------------------------------------------------------------------
 * MAF (hava kütle akışı, PID 10) tabanlı ANLIK yakıt tüketimi hesabı.
 *
 * trip-recorder.js zaten aynı stokiyometrik hava/yakıt oranı yöntemiyle
 * YOLCULUK TOPLAMI yakıt tüketimini hesaplıyordu - bu dosya AYNI formülü
 * (kod tekrarını önlemek için) paylaşılan bir yere taşır ve dashboard'daki
 * "Anlık Tüketim" widget'ının (bkz. obd/widget-registry.js CALC_L100)
 * saniye saniye değişen L/100km değerini üretir.
 *
 * DÜRÜSTLÜK NOTU: Standart OBD Mod 01'de doğrudan "anlık tüketim" PID'i
 * YOKTUR - bu, MAF ve hız üzerinden TAHMİN edilir (Torque ve benzeri
 * uygulamaların kullandığı yaygın yaklaşım). Araç dururken (hız 0) L/100km
 * tanımsızdır - bu durumda saatlik tüketim (L/h) döndürülür.
 * ---------------------------------------------------------------------------
 */

import { Preferences } from '@capacitor/preferences';
import { getLivePidValue } from '../core/vehicle-live-data-store.js';
import { getVehicleInfo } from '../core/vehicle-info-store.js';
import { queryPid } from '../obd/elm327.js';

/** Yakıta göre stokiyometrik hava/yakıt oranı (kütlece) ve yoğunluk (g/L). */
const FUELS = {
  petrol: { afr: 14.7, density: 750 },
  lpg: { afr: 15.6, density: 540 },
  diesel: { afr: 14.5, density: 835 },
};

/** Aracın bildirdiği yakıt tipine (PID 51) uyan sabitler; bilinmiyorsa benzin. */
function currentFuel() {
  const type = getVehicleInfo().fuelType ?? '';
  if (/dizel/i.test(type)) return FUELS.diesel;
  if (/lpg|propan/i.test(type)) return FUELS.lpg;
  return FUELS.petrol;
}

/**
 * MAF değerinden (g/s) saatlik yakıt tüketimini (L/h) hesaplar.
 * @param {number} mafGramsPerSecond
 * @returns {number}
 */
export function estimateLitersPerHour(mafGramsPerSecond) {
  const { afr, density } = currentFuel();
  return (mafGramsPerSecond * 3600) / (afr * density);
}

const ENGINE_KEY = 'sda_engine_cc';
/** @type {number|null} Motor hacmi (cm³); hava akış sensörü olmayan araçta tahmin için kullanıcı girer. */
let engineCc = null;

export async function initEngineSize() {
  const { value } = await Preferences.get({ key: ENGINE_KEY });
  engineCc = Number(value) || null;
}
export const getEngineCc = () => engineCc;
export async function setEngineCc(cc) {
  engineCc = cc >= 500 && cc <= 8000 ? Math.round(cc) : null;
  await Preferences.set({ key: ENGINE_KEY, value: String(engineCc ?? '') });
}

/** Silindirin havayla dolma oranı (atmosferik benzinli motorda tipik ortalama). */
const VOLUMETRIC_EFFICIENCY = 0.8;

/**
 * Hava akış sensörü yoksa hava kütlesi: ideal gaz denklemi (emme basıncı, sıcaklığı, devir, hacim).
 * @returns {number} g/s
 */
export function airflowFromPressure({ rpm, mapKpa, intakeC, cc }) {
  const litersPerSecond = (rpm / 120) * (cc / 1000) * VOLUMETRIC_EFFICIENCY; // dört zamanlı: 2 turda bir dolum
  return (litersPerSecond * mapKpa * 28.97) / (8.314 * (intakeC + 273.15));
}

/** Emme sıcaklığı yavaş değişir: her ölçümde sorulmaz. */
let intake = { value: 25, at: 0 };

async function estimateAirflow() {
  if (!engineCc || currentFuel() === FUELS.diesel) return null; // dizelde hava yakıtla orantılı değildir
  const map = await queryPid('0B');
  const rpm = getLivePidValue('0C') ?? await queryPid('0C');
  if (!map || !rpm) return null;
  if (Date.now() - intake.at > 30000) intake = { value: (await queryPid('0F'))?.value ?? intake.value, at: Date.now() };
  return airflowFromPressure({ rpm: rpm.value, mapKpa: map.value, intakeC: intake.value, cc: engineCc });
}

/** Bu araçta yakıt akışı hesaplanabiliyor mu (Panel'deki "Anlık Tüketim" kartı için). */
export function canEstimateFuel() {
  const has = (pid) => getVehicleInfo().supportedPids.includes(pid);
  return has('5E') || has('10') || (has('0B') && has('0C') && engineCc !== null && currentFuel() !== FUELS.diesel);
}

/** @type {{value: number, at: number}|null} */
let latest = null;

/** Son ölçülen yakıt akışı (L/h); 8 saniyeden eskiyse null. */
export const getLatestLitersPerHour = () => (latest && Date.now() - latest.at < 8000 ? latest.value : null);

/**
 * Anlık yakıt akışı (L/h). Sırasıyla: aracın bildirdiği gerçek akış (PID 5E), hava akış sensöründen (PID 10)
 * tahmin, emme basıncı + motor hacminden tahmin. Hiçbiri yoksa null.
 * @returns {Promise<number|null>}
 */
export async function readLitersPerHour() {
  const value = await measure();
  if (value !== null) latest = { value, at: Date.now() };
  return value;
}

async function measure() {
  const { supportedPids } = getVehicleInfo();
  if (supportedPids.includes('5E')) {
    const rate = await queryPid('5E');
    if (rate) return rate.value;
  }
  if (supportedPids.length === 0 || supportedPids.includes('10')) {
    const maf = await queryPid('10');
    if (maf) return estimateLitersPerHour(maf.value);
  }
  const air = await estimateAirflow();
  return air === null ? null : estimateLitersPerHour(air);
}

/**
 * Saatlik tüketimi (L/h) ve o andaki hızı (km/h) kullanarak 100 km başına
 * tüketimi hesaplar. Hız çok düşükken (rölanti/duruş) sonuç anlamsız
 * (sonsuza yaklaşan) büyüklüklere ulaşacağından, bu durumda `null` döner -
 * çağıran taraf (dashboard-view.js) bunu "L/h" birimiyle göstermeye
 * geçebilir.
 * @param {number} litersPerHour
 * @param {number} speedKmh
 * @param {number} [minSpeedKmh=5] - Bu hızın altında L/100km hesabı güvenilmez sayılır.
 * @returns {number|null}
 */
export function estimateLitersPer100Km(litersPerHour, speedKmh, minSpeedKmh = 5) {
  if (speedKmh < minSpeedKmh) return null;
  return (litersPerHour / speedKmh) * 100;
}
