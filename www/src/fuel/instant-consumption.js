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

/**
 * Anlık yakıt akışı (L/h). Araç gerçek yakıt akışını (PID 5E) bildiriyorsa o, yoksa hava akışından (PID 10)
 * tahmin kullanılır. İkisi de yoksa null.
 * @returns {Promise<number|null>}
 */
export async function readLitersPerHour() {
  const { supportedPids } = getVehicleInfo();
  if (supportedPids.includes('5E')) {
    const rate = await queryPid('5E');
    if (rate) return rate.value;
  }
  if (supportedPids.length > 0 && !supportedPids.includes('10')) return null;
  const maf = await queryPid('10');
  return maf ? estimateLitersPerHour(maf.value) : null;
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
