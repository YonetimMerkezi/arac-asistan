/**
 * trip-report-excel.js
 * ---------------------------------------------------------------------------
 * Tek bir yolculuğun Excel raporunu üretir (SheetJS/xlsx).
 *
 * İki sayfa üretir: "Özet" (yolculuk istatistikleri) ve "GPS İzi"
 * (her nokta). trip-report-pdf.js gibi yalnızca üretimle ilgilenir,
 * dosya kaydetme çağıran tarafa bırakılır.
 * ---------------------------------------------------------------------------
 */

import * as XLSX from 'xlsx';
import { movingSeconds } from './trip-stats.js';

/**
 * Bir yolculuk için Excel raporu oluşturur.
 * @param {import('../data/trip-repository.js').Trip} trip
 * @param {import('../data/trip-repository.js').TripPoint[]} points
 * @returns {Blob}
 */
export function generateTripExcelReport(trip, points) {
  const workbook = XLSX.utils.book_new();
  const movingS = trip.moving_s ?? movingSeconds(points, trip.start_time, trip.end_time ?? Date.now());

  const summarySheet = XLSX.utils.aoa_to_sheet([
    ['Alan', 'Değer'],
    ['Başlangıç', formatDate(trip.start_time)],
    ['Bitiş', trip.end_time ? formatDate(trip.end_time) : 'Devam ediyor'],
    ['Toplam süre, molalı (saniye)', trip.duration_s],
    ['Sürüş süresi, molasız (saniye)', movingS],
    ['Mola (saniye)', Math.max(0, trip.duration_s - movingS)],
    ['Dış Sıcaklık, ortalama (°C)', trip.outside_temp ?? ''],
    ['Mesafe (km)', trip.distance_km],
    ['Ortalama Hız (km/h)', trip.avg_speed_kmh],
    ['Maksimum Hız (km/h)', trip.max_speed_kmh],
    ['Tahmini Yakıt Tüketimi (L)', trip.fuel_used_l],
    ['Yakıt Maliyeti (₺)', trip.fuel_cost ?? ''],
  ]);
  XLSX.utils.book_append_sheet(workbook, summarySheet, 'Özet');

  const pointsSheet = XLSX.utils.json_to_sheet(
    points.map((p) => ({
      Zaman: formatDate(p.recorded_at),
      Enlem: p.latitude,
      Boylam: p.longitude,
      'Hız (km/h)': p.speed_kmh ?? '',
    })),
  );
  XLSX.utils.book_append_sheet(workbook, pointsSheet, 'GPS İzi');

  const arrayBuffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  return new Blob([arrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

/**
 * @param {number} unixMs
 * @returns {string}
 */
function formatDate(unixMs) {
  return new Date(unixMs).toLocaleString('tr-TR');
}
