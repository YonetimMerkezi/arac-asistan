/**
 * fuel-stats.js
 * Yakıt kayıtlarından GERÇEK tüketim ve km maliyeti (saf hesap).
 *
 * Depodan depoya yöntem: kilometresi yazılmış iki "depo doldu" kaydı arasında alınan litre, o arada yakılandır.
 * Aradaki kısmi alımlar da toplama girer. LPG'li araçta her yakıt ayrı hesaplanır (km iki yakıtla ortak gidilir).
 */

const MIN_KM = 50;

/**
 * @param {import('../data/fuel-repository.js').FuelPurchase[]} purchases
 * @param {number} [now]
 */
export function computeFuelStats(purchases, now = Date.now()) {
  // Aynı güne yazılan kayıtlar kilometreye göre sıralanır.
  const day = (t) => new Date(t).setHours(0, 0, 0, 0);
  const rows = [...purchases].sort((a, b) => day(a.purchased_at) - day(b.purchased_at)
    || (a.odometer_km && b.odometer_km ? a.odometer_km - b.odometer_km : 0) || a.purchased_at - b.purchased_at);

  const byType = new Map();
  for (const row of rows) {
    if (!row.fuel_type) continue; // eski kayıt: yakıt türü bilinmiyor
    const t = byType.get(row.fuel_type) ?? { anchorKm: null, liters: 0, totalKm: 0, totalLiters: 0, last: null };
    byType.set(row.fuel_type, t);
    if (t.anchorKm !== null) t.liters += row.liters;
    if (!row.full_tank || !row.odometer_km) continue;
    const km = t.anchorKm === null ? 0 : row.odometer_km - t.anchorKm;
    if (t.anchorKm !== null && km >= 0 && km < MIN_KM) continue; // çok kısa ara: sonraki dolumla birleşir
    if (km >= MIN_KM) {
      t.last = (t.liters / km) * 100;
      t.totalKm += km;
      t.totalLiters += t.liters;
    }
    t.anchorKm = row.odometer_km; // km geriye gittiyse (yanlış giriş) buradan yeniden başlanır
    t.liters = 0;
  }

  const consumption = [...byType].filter(([, t]) => t.totalKm > 0).map(([fuelType, t]) => ({
    fuelType, average: (t.totalLiters / t.totalKm) * 100, last: t.last, km: t.totalKm,
  }));

  // Km maliyeti: ilk ve son kilometreli kayıt arasında ödenen toplam (ilk alım o yolun başındaki depodur, sayılmaz).
  const withKm = rows.filter((r) => r.odometer_km);
  const [first, last] = [withKm[0], withKm[withKm.length - 1]];
  const km = first ? last.odometer_km - first.odometer_km : 0;
  const spent = first ? rows.slice(rows.indexOf(first) + 1, rows.indexOf(last) + 1).reduce((s, r) => s + r.amount, 0) : 0;

  const month = new Date(now);
  const monthStart = new Date(month.getFullYear(), month.getMonth(), 1).getTime();
  return {
    consumption,
    costPerKm: km >= MIN_KM && spent > 0 ? spent / km : null,
    monthAmount: rows.filter((r) => r.purchased_at >= monthStart).reduce((s, r) => s + r.amount, 0),
  };
}
