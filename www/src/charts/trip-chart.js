/**
 * trip-chart.js
 * ---------------------------------------------------------------------------
 * Chart.js sarmalayıcısı: bir yolculuğun GPS noktalarından hız-zaman
 * grafiği çizer. Hem geçmiş yolculuk detayında hem (ileride) canlı grafik
 * ekranında aynı fonksiyon kullanılabilir - kod tekrarını önler.
 * ---------------------------------------------------------------------------
 */

import { Chart } from 'chart.js/auto';
import { SPEED_STOPS } from '../trip/speed-colors.js';
import { logInfo } from '../core/logger.js';

/** @type {Map<HTMLCanvasElement, Chart>} Aynı canvas'a tekrar çizerken önceki grafiği yok etmek için. */
const activeCharts = new Map();

/** Dikey geçiş: her yükseklik (hız) kendi rengini alır, çizgide keskin renk sınırı oluşmaz. */
function speedGradient(chart, alpha) {
  const { ctx, scales: { y } } = chart;
  // İlk kurulumda eksen henüz yerleşmemiştir.
  if (!chart.chartArea || !y || !Number.isFinite(y.getPixelForValue(0))) return `#22c55e${alpha}`;
  const top = Math.max(1, y.max);
  const gradient = ctx.createLinearGradient(0, y.getPixelForValue(0), 0, y.getPixelForValue(top));
  for (const [kmh, color] of SPEED_STOPS) if (kmh <= top) gradient.addColorStop(kmh / top, `${color}${alpha}`);
  const below = [...SPEED_STOPS].reverse().find(([kmh]) => kmh <= top);
  gradient.addColorStop(1, `${below[1]}${alpha}`);
  return gradient;
}

/** Canlı kayıtta yeni noktaları grafiğe ekler (grafik yeniden kurulmaz). */
export function updateTripSpeedChart(canvas, points) {
  const chart = activeCharts.get(canvas);
  if (!chart || !canvas.isConnected || points.length === 0) return;
  chart.$points = points;
  const minute = (p) => (p.recorded_at - points[0].recorded_at) / 60000;
  chart.data.datasets[0].data = points.map((p) => ({ x: minute(p), y: p.speed_kmh ?? 0 }));
  chart.options.scales.x.max = minute(points[points.length - 1]) || 1;
  chart.update('none');
}

/**
 * Yolculuğun hız grafiğini çizer: çizgi haritadaki renklerle boyanır, kesikli bölüm GPS'siz (tahmini) yerdir.
 * @param {HTMLCanvasElement} canvas
 * @param {import('../data/trip-repository.js').TripPoint[]} points
 * @param {{averageKmh?: number|null, onSelect?: (index: number|null) => void}} [options] - onSelect: grafikte dokunulan nokta.
 */
export function renderTripSpeedChart(canvas, points, { averageKmh = null, onSelect } = {}) {
  destroyTripChart(canvas);
  if (points.length === 0) return;

  const startTime = points[0].recorded_at;
  const minute = (p) => (p.recorded_at - startTime) / 60000;
  const lastMinute = minute(points[points.length - 1]);
  const styles = getComputedStyle(canvas);
  const ink = styles.getPropertyValue('--sda-text-muted').trim() || '#8b919c';

  const chart = new Chart(canvas, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'Hız',
          data: points.map((p) => ({ x: minute(p), y: p.speed_kmh ?? 0 })),
          segment: {
            borderDash: (c) => (c.chart.$points?.[c.p1DataIndex]?.estimated ? [5, 4] : undefined),
          },
          borderColor: (c) => speedGradient(c.chart, ''),
          backgroundColor: (c) => speedGradient(c.chart, '33'),
          fill: true,
          tension: 0.2,
          pointRadius: 0,
          pointHoverRadius: 5,
          borderWidth: 2.5,
        },
        ...(averageKmh > 0 ? [{
          label: 'Ortalama',
          data: [{ x: 0, y: averageKmh }, { x: lastMinute, y: averageKmh }],
          borderColor: ink, borderWidth: 1.5, borderDash: [2, 4], pointRadius: 0, pointHitRadius: 0, fill: false,
        }] : []),
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      onHover: (_event, items) => onSelect?.(items.find((i) => i.datasetIndex === 0)?.index ?? null),
      scales: {
        x: { type: 'linear', min: 0, max: lastMinute || 1, ticks: { maxTicksLimit: 8, color: ink, callback: (v) => Math.round(v * 10) / 10 }, grid: { display: false }, title: { display: true, text: 'Dakika', color: ink } },
        y: { beginAtZero: true, ticks: { color: ink }, grid: { color: `${ink}33` }, title: { display: true, text: 'km/sa', color: ink } },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          filter: (item) => item.datasetIndex === 0,
          callbacks: {
            title: (items) => (items[0] ? new Date(items[0].chart.$points[items[0].dataIndex].recorded_at).toLocaleTimeString('tr-TR') : ''),
            label: (item) => `${Math.round(item.parsed.y)} km/sa${item.chart.$points[item.dataIndex].estimated ? ' (tahmini)' : ''}`,
          },
        },
      },
    },
  });

  chart.$points = points;
  activeCharts.set(canvas, chart);
  logInfo('trip-chart', `Grafik çizildi: ${points.length} nokta`);
}

/**
 * Bir canvas'a ait grafiği yok eder (görünüm değişirken bellek sızıntısı önleme).
 * @param {HTMLCanvasElement} canvas
 */
export function destroyTripChart(canvas) {
  const chart = activeCharts.get(canvas);
  if (chart) {
    chart.destroy();
    activeCharts.delete(canvas);
  }
}
