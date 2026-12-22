/**
 * maintenance-status.js
 * Bir bakım kaleminin kalan km / kalan gün durumunun TEK hesabı: Yakıt & Bakım ekranı, sürüş analizi, sesli
 * hatırlatma ve sesli komut hep bunu kullanır.
 */

const DAY_MS = 24 * 3600 * 1000;

/**
 * @param {import('../data/maintenance-repository.js').MaintenanceItem} item
 * @param {number|null} odometerKm
 * @param {number} [now]
 * @returns {{kmRemaining: number|null, daysRemaining: number|null, due: boolean}}
 */
export function getMaintenanceStatus(item, odometerKm, now = Date.now()) {
  const kmRemaining = item.interval_km && item.last_done_km != null && odometerKm != null
    ? item.last_done_km + item.interval_km - odometerKm
    : null;

  let daysRemaining = null;
  if (item.interval_months && item.last_done_date != null) {
    const dueDate = new Date(item.last_done_date);
    const day = dueDate.getDate();
    dueDate.setMonth(dueDate.getMonth() + item.interval_months);
    if (dueDate.getDate() !== day) dueDate.setDate(0); // 31 Ocak + 1 ay = Şubat'ın son günü
    daysRemaining = Math.ceil((dueDate.getTime() - now) / DAY_MS);
  }

  return {
    kmRemaining,
    daysRemaining,
    due: (kmRemaining !== null && kmRemaining <= 0) || (daysRemaining !== null && daysRemaining <= 0),
  };
}

/** Durumu kısa metne çevirir: "2.400 km · 45 gün kaldı", "Süresi geçti"... */
export function maintenanceText({ kmRemaining, daysRemaining, due }) {
  if (due) return 'Süresi geçti';
  const parts = [];
  if (kmRemaining !== null) parts.push(`${Math.round(kmRemaining).toLocaleString('tr-TR')} km`);
  if (daysRemaining !== null) parts.push(`${daysRemaining} gün`);
  return parts.length ? `${parts.join(' veya ')} kaldı` : 'Kilometre girilince hesaplanır';
}
