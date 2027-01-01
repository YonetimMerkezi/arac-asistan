/**
 * trip-report-images.js
 * Paylaşılan rapordaki harita ve hız grafiği (ekrandaki kitaplıklardan bağımsız, doğrudan tuvale çizilir).
 */

import { colorForSpeed, SPEED_STOPS } from './speed-colors.js';
import { osmTileUrl } from '../maps/osm-tiles.js';
import { getTileBlob } from '../maps/offline-region-store.js';

const TILE = 256;

function canvasOf(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return [canvas, canvas.getContext('2d')];
}

/** Web Mercator: dünya genişliği 1 olan koordinat. */
const project = (lat, lon) => {
  const sin = Math.sin((lat * Math.PI) / 180);
  return [(lon + 180) / 360, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)];
};

async function loadTile(z, x, y) {
  const blob = await getTileBlob(z, x, y).catch(() => null);
  const url = blob ? URL.createObjectURL(blob) : osmTileUrl(z, x, y);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const done = (value) => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => done(null), 6000);
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = url;
  });
}

/** Rota haritası (JPEG). Karo alınamazsa (internet yok) rota düz zemine çizilir. */
export async function renderRouteImage(points, width = 1000, height = 640) {
  const xy = points.map((p) => project(p.latitude, p.longitude));
  const xs = xy.map((p) => p[0]);
  const ys = xy.map((p) => p[1]);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  let zoom = 17;
  while (zoom > 2 && ((maxX - minX) * TILE * 2 ** zoom > width - 80 || (maxY - minY) * TILE * 2 ** zoom > height - 80)) zoom -= 1;
  const scale = TILE * 2 ** zoom;
  const left = ((minX + maxX) / 2) * scale - width / 2;
  const top = ((minY + maxY) / 2) * scale - height / 2;
  const [canvas, ctx] = canvasOf(width, height);
  ctx.fillStyle = '#e8e6df';
  ctx.fillRect(0, 0, width, height);

  const jobs = [];
  for (let x = Math.floor(left / TILE); x <= Math.floor((left + width) / TILE); x += 1) {
    for (let y = Math.floor(top / TILE); y <= Math.floor((top + height) / TILE); y += 1) {
      jobs.push(loadTile(zoom, x, y).then((img) => { if (img) ctx.drawImage(img, x * TILE - left, y * TILE - top, TILE, TILE); }));
    }
  }
  await Promise.all(jobs);

  const at = (i) => [xy[i][0] * scale - left, xy[i][1] * scale - top];
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#14171c99';
  ctx.lineWidth = 10;
  ctx.beginPath();
  xy.forEach((_, i) => ctx[i ? 'lineTo' : 'moveTo'](...at(i)));
  ctx.stroke();
  ctx.lineWidth = 6;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [at(i - 1), at(i)];
    const gradient = ctx.createLinearGradient(...a, ...b);
    gradient.addColorStop(0, colorForSpeed(points[i - 1].speed_kmh));
    gradient.addColorStop(1, colorForSpeed(points[i].speed_kmh));
    ctx.strokeStyle = gradient;
    ctx.beginPath();
    ctx.moveTo(...a);
    ctx.lineTo(...b);
    ctx.stroke();
  }
  for (const [index, color] of [[0, '#16a34a'], [points.length - 1, '#14171c']]) {
    ctx.beginPath();
    ctx.arc(...at(index), 11, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
  ctx.font = '16px sans-serif';
  ctx.fillStyle = '#333';
  ctx.textAlign = 'right';
  ctx.fillText('© OpenStreetMap katkıda bulunanlar', width - 10, height - 10);
  return canvas.toDataURL('image/jpeg', 0.85);
}

/** Hız-zaman grafiği (JPEG). */
export function renderSpeedImage(points, width = 1000, height = 420) {
  const [canvas, ctx] = canvasOf(width, height);
  const [left, right, top, bottom] = [60, 20, 20, 50];
  const start = points[0].recorded_at;
  const span = Math.max(1, points[points.length - 1].recorded_at - start);
  const max = Math.max(60, Math.ceil(Math.max(...points.map((p) => p.speed_kmh ?? 0)) / 20) * 20);
  const x = (p) => left + ((p.recorded_at - start) / span) * (width - left - right);
  const y = (kmh) => height - bottom - (kmh / max) * (height - top - bottom);

  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.font = '18px sans-serif';
  ctx.fillStyle = '#555';
  ctx.strokeStyle = '#ddd';
  ctx.textAlign = 'right';
  for (let v = 0; v <= max; v += max > 120 ? 40 : 20) {
    ctx.beginPath();
    ctx.moveTo(left, y(v));
    ctx.lineTo(width - right, y(v));
    ctx.stroke();
    ctx.fillText(String(v), left - 8, y(v) + 6);
  }
  ctx.textAlign = 'center';
  for (let i = 0; i <= 5; i += 1) {
    const time = new Date(start + (span * i) / 5).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
    ctx.fillText(time, left + 25 + ((width - left - right - 50) * i) / 5, height - 18);
  }

  const gradient = ctx.createLinearGradient(0, y(0), 0, y(max));
  for (const [kmh, color] of SPEED_STOPS) if (kmh <= max) gradient.addColorStop(kmh / max, color);
  ctx.strokeStyle = gradient;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  points.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](x(p), y(p.speed_kmh ?? 0)));
  ctx.stroke();
  return canvas.toDataURL('image/jpeg', 0.9);
}
