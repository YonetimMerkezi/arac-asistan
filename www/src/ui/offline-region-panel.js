/**
 * offline-region-panel.js
 * "Bölge İndir" penceresi: haritada görünen alanı internetsiz kullanım için indirir, indirilenleri listeler ve siler.
 */

import { openModal } from './components/modal.js';
import { downloadRegion, planRegion } from '../maps/offline-region-download.js';
import { listRegions, deleteRegion } from '../maps/offline-region-store.js';
import { reverseGeocodeIlIlce } from '../maps/reverse-geocode.js';
import { escapeHtml } from '../core/html.js';
import { iconMarkup } from './icons.js';

const DETAIL = { 14: 'bütün sokaklar', 13: 'sokakların çoğu', 12: 'yalnızca ana yollar' };
const megabytes = (bytes) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;

/** @type {{controller: AbortController, text: string, percent: number, paint: () => void}|null} Pencere kapansa da süren indirme. */
let job = null;

/** @param {import('maplibre-gl').Map} map */
export function openOfflineRegionPanel(map) {
  const bounds = map.getBounds();
  const bbox = { south: bounds.getSouth(), west: bounds.getWest(), north: bounds.getNorth(), east: bounds.getEast() };
  const plan = planRegion(bbox);
  const bodyHtml = `
    <p class="sg-hero__note" style="margin:0 0 12px;">Haritada görünen alan telefona iner; internet yokken harita görünür, akaryakıt, hastane, otopark ve servis aranabilir. Rota hesaplamak ve güncel fiyat için internet gerekir.</p>
    <p class="sg-region-plan">${plan ? `Bu alan: <strong>yaklaşık ${megabytes(plan.bytes)}</strong>, ${DETAIL[plan.maxZoom]}` : 'Görünen alan çok geniş. Pencereyi kapatıp haritayı biraz yakınlaştırın.'}</p>
    <input type="text" data-region-name placeholder="Bölge adı" aria-label="Bölge adı" class="sda-input" style="width:100%; margin-bottom:10px; box-sizing:border-box;" />
    <button type="button" data-download-region class="sg-main"></button>
    <div data-download-progress hidden style="margin-bottom:12px;">
      <div class="sg-bar" style="margin:0;"><i data-progress-bar style="width:0;"></i></div>
      <p data-progress-label class="sg-hero__note" role="status"></p>
    </div>
    <p class="sg-title">İndirilmiş bölgeler</p>
    <div data-region-list></div>`;

  openModal({ title: 'Bölge İndir (Çevrimdışı)', bodyHtml, onMount: (body) => {
    const nameInput = body.querySelector('[data-region-name]');
    const button = body.querySelector('[data-download-region]');
    const progress = body.querySelector('[data-download-progress]');
    const listEl = body.querySelector('[data-region-list]');

    const paint = () => {
      button.innerHTML = job ? 'Durdur' : `${iconMarkup('download', { size: 20 })} Görünen alanı indir`;
      button.disabled = !job && !plan;
      nameInput.disabled = Boolean(job);
      if (!job) return;
      progress.hidden = false;
      body.querySelector('[data-progress-bar]').style.width = `${job.percent}%`;
      body.querySelector('[data-progress-label]').textContent = job.text;
    };
    if (job) job.paint = paint; // süren indirmeye yeniden bağlan
    paint();
    void renderRegionList(listEl);
    void suggestName(bbox).then((name) => { if (name && !nameInput.value) nameInput.value = name; });

    button.addEventListener('click', async () => {
      if (job) { job.controller.abort(); return; }
      const current = { controller: new AbortController(), text: 'Hazırlanıyor…', percent: 0, paint };
      job = current;
      paint();
      const result = await downloadRegion({
        name: nameInput.value.trim() || `Bölge ${new Date().toLocaleDateString('tr-TR')}`,
        bbox,
        maxZoom: plan.maxZoom,
        signal: current.controller.signal,
        onProgress: ({ phase, completed, total, bytes }) => {
          const percent = Math.floor((completed / total) * 100);
          if (phase === 'tiles' && percent === current.percent && completed % 20) return;
          current.percent = percent;
          current.text = phase === 'pois' ? 'Harita indi, noktalar alınıyor…' : `%${percent} · ${megabytes(bytes)} indi`;
          current.paint();
        },
      }).catch((error) => ({ ok: false, error: `İndirilemedi: ${error.message}` }));
      current.text = result.ok
        ? `"${result.region.name}" indi: ${megabytes(result.region.bytes)}${result.region.poiCount === null ? '. Noktalar alınamadı; bölgeyi sonra yeniden indirirseniz tamamlanır.' : `, ${result.region.poiCount} nokta.`}`
        : result.error;
      current.paint();
      job = null;
      current.paint();
      document.querySelectorAll('[data-region-list]').forEach((el) => void renderRegionList(el));
    });
  } });
}

/** Alanın ortasına göre ad: dar alanda ilçe, genişte il. */
async function suggestName({ south, west, north, east }) {
  const place = await reverseGeocodeIlIlce((south + north) / 2, (west + east) / 2);
  if (!place) return '';
  return north - south > 0.4 ? `${place.il} ve çevresi` : `${place.ilce}, ${place.il}`;
}

/** @param {HTMLElement} listEl */
async function renderRegionList(listEl) {
  const regions = await listRegions();
  if (regions.length === 0) {
    listEl.innerHTML = '<div class="sg-list"><p class="sg-empty">Henüz indirilmiş bölge yok.</p></div>';
    return;
  }
  const detail = (region) => (region.format === 'vector'
    ? `${megabytes(region.bytes)} · ${region.poiCount === null ? 'noktalar alınamadı' : `${region.poiCount} nokta`}`
    : 'Eski biçim: silip yeniden indirin');
  listEl.innerHTML = `<div class="sg-list">${regions.map((region) => `
    <div class="sg-row">
      <div class="sg-row__body">
        <p class="sg-row__top"><span>${escapeHtml(region.name)}</span></p>
        <p class="sg-row__sub">${detail(region)} · ${new Date(region.downloadedAt).toLocaleDateString('tr-TR')}</p>
      </div>
      <button type="button" data-delete-region="${region.id}" class="sg-icon sg-icon--danger" aria-label="${escapeHtml(region.name)} bölgesini sil">${iconMarkup('delete', { size: 20 })}</button>
    </div>`).join('')}</div>`;

  listEl.querySelectorAll('[data-delete-region]').forEach((button) => {
    button.addEventListener('click', async () => {
      if (job) { alert('İndirme sürerken bölge silinemez.'); return; }
      if (!confirm('Bu bölge telefondan silinsin mi?')) return;
      button.disabled = true;
      await deleteRegion(button.dataset.deleteRegion);
      await renderRegionList(listEl);
    });
  });
}
