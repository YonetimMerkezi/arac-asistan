/**
 * navigation-fuel-panel.js
 * ---------------------------------------------------------------------------
 * Harita ekranındaki "Yakıt" kategorisinin TÜM zengin davranışı burada
 * toplanır: marka filtre sekmeleri, markaya göre RENKLİ işaretçiler, bir
 * istasyona dokununca açılan "Marka Ata + Kaydet + fiyat tablosu" modalı, ve
 * bölgedeki TÜM dağıtıcıları gösteren bağımsız fiyat tablosu.
 *
 * navigation-view.js'ten BİLİNÇLİ olarak ayrıldı (kod standardı: dosya başına
 * maks. 500 satır) - navigasyon ekranı yalnızca haritayı/favorileri/rotayı
 * yönetir, bu dosya yalnızca "Yakıt" panelini. İkisi arasındaki tek bağlantı
 * navigation-view.js'in bu dosyanın export ettiği fonksiyonları çağırmasıdır
 * (Single Responsibility - her dosya kendi kaygısını taşır).
 * ---------------------------------------------------------------------------
 */

import L from 'leaflet';
import { matchStationByName, getProvinceFuelPrices, getLpgProvider, resolveLpgPrice, getPriceFreshness } from '../maps/fuel-price-service.js';
import { getFuelStationCache, forceRefreshFuelStationCache } from '../maps/fuel-station-cache.js';
import { isFavoriteBrand, toggleFavoriteBrand } from '../core/favorite-brands-store.js';
import { getAssignedBrand, assignBrand, removeStation, assignLpgProvider, getStationPrice, setStationPrice } from '../maps/station-brand-store.js';
import { setPendingFuelSelection } from '../core/pending-fuel-selection.js';
import { navigateTo } from '../core/view-router.js';
import { brandBadgeMarkup, brandMarkerMarkup, brandColor } from './components/brand-badge.js';
import { BRAND_CATALOG, nameHasBrand, resolveBrandVisual, normalizeBrandKey } from '../core/brand-catalog.js';
import { openModal, closeModal } from './components/modal.js';
import { iconMarkup } from './icons.js';

/** @type {string[]} "LPG Sağlayıcı" açılır menüsünde sunulan yaygın seçenekler - liste dışı bir sağlayıcı için "Diğer..." seçilip elle yazılabilir. */
const KNOWN_LPG_PROVIDERS = ['Aygaz', 'Milangaz', 'İpragaz', 'Balpet', 'Lipetgaz', 'Turkuaz Gaz'];

/** @type {import('leaflet').Marker[]} Yalnızca bu panelin çizdiği işaretçiler (navigation-view.js'in genel POI işaretçilerinden ayrı). */
let fitPending = true;
let fuelMarkers = [];

/** @type {string|null} Seçili marka filtresi (null = Tümü). */
let selectedBrandFilter = null;

/**
 * Bir kategori değişiminde (ör. Yakıt'tan Otopark'a geçilirken) çağrılmalıdır -
 * bu panelin işaretçilerini haritadan kaldırır ve filtre seçimini sıfırlar.
 * @param {import('leaflet').Map} map
 */
/** Bir sonraki çizimde haritayı istasyonlara sığdırır (kategori düğmesine basılınca). */
export function requestFuelFit() { fitPending = true; }

export function clearFuelPanel(map) {
  fuelMarkers.forEach((m) => map.removeLayer(m));
  fuelMarkers = [];
  selectedBrandFilter = null;
  fitPending = true;
}

/**
 * Yakıt panelinin TAMAMINI (filtre sekmeleri + işaretçiler + liste + bölge
 * fiyat tablosu) çizer. Hem canlı arama hem önbellek güncellemesi yolundan
 * çağrılabilir (kod tekrarını önler).
 * @param {Object} args
 * @param {import('leaflet').Map} args.map
 * @param {HTMLElement} args.container - navigation-view.js'in ana konteyneri.
 * @param {import('../maps/poi-search.js').PoiResult[]} args.results
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} args.prices
 * @param {{il: string, ilce: string}|null} args.location
 * @param {number} [args.fetchedAt] - Bu verinin çekildiği an (Date.now()) - "X dk önce
 *   güncellendi" metni ve elle yenileme düğmesi için kullanılır.
 */
export function renderFuelPanel({ map, container, results, prices, location, fetchedAt }) {
  const listEl = container.querySelector('[data-poi-list]');
  const priceTableEl = container.querySelector('[data-price-table]');
  const statusEl = container.querySelector('[data-status]');
  const filterEl = container.querySelector('[data-brand-filter]');

  const rerender = () => renderFuelPanel({ map, container, results, prices, location, fetchedAt });

  renderBrandFilterTabs(filterEl, prices, rerender);

  const filtered = selectedBrandFilter
    ? results.filter((poi) => sameBrand(resolveStationBrand(poi, prices), selectedBrandFilter))
    : results;

  renderMarkersAndList({ map, filtered, prices, listEl, statusEl, location, onChange: rerender });

  // Bölgedeki TÜM dağıtıcıların fiyatı - haritadaki yakın istasyonlarla
  // eşleştirmeye ÇALIŞMADAN, bağımsız bir "tüm firmalar" tablosu. OSM'deki
  // marka etiketleri çoğu istasyonda eksik olduğu için bu, "en azından
  // bölgedeki tüm fiyatları güvenilir şekilde gör" ihtiyacını karşılar.
  if (priceTableEl) {
    if (location && prices.some((p) => p.benzin !== null)) {
      // NOT: LPG "ödünç fiyat" çözümlemesi (bkz. resolveLpgPrice) saf LPG
      // firmalarının (Aygaz, Milangaz vb.) satırlarına ihtiyaç duyar - o
      // satırların benzin'i null olduğu için aşağıdaki filtre onları
      // GÖSTERİM listesinden eler, ama çözümleme için tam `prices` listesi
      // ayrıca (4. parametre) gönderilir.
      renderRegionPriceTable(priceTableEl, prices.filter((p) => p.benzin !== null), location, prices, fetchedAt);
    } else {
      renderFuelPriceEmptyState(priceTableEl, fetchedAt);
    }
  }
}

/**
 * Fiyat verisi henüz gelmemişken (yeni/hiç ziyaret edilmemiş bölge, ya da
 * geçici bir ağ aksaklığı) gösterilen sade durum: kısa açıklama + elle
 * yenileme düğmesi - kullanıcı 15 dakikalık otomatik tazelemeyi beklemek
 * zorunda kalmasın diye.
 * @param {HTMLElement} priceTableEl
 * @param {number} [fetchedAt]
 */
function renderFuelPriceEmptyState(priceTableEl, fetchedAt) {
  priceTableEl.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;">
      <p class="sda-card__label" style="margin:0;">Bu bölge için fiyat verisi henüz yok.${lastUpdatedSuffix(fetchedAt)}</p>
      <button type="button" data-fuel-price-refresh class="sda-btn sda-btn--secondary" style="flex-shrink:0; padding:6px 10px; white-space:nowrap;">
        ${iconMarkup('refresh', { size: 16 })} Güncelle
      </button>
    </div>
  `;
  bindFuelPriceRefreshButton(priceTableEl);
}

/**
 * "X dk önce güncellendi" biçiminde küçük bir ek metin üretir (fetchedAt
 * yoksa boş döner).
 * @param {number} [fetchedAt]
 * @returns {string}
 */
function lastUpdatedSuffix(fetchedAt) {
  if (!fetchedAt) return '';
  const ageMinutes = Math.round((Date.now() - fetchedAt) / 60000);
  const ageText = ageMinutes > 0 ? `${ageMinutes} dk önce güncellendi` : 'az önce güncellendi';
  return ` (${ageText})`;
}

/**
 * Fiyat listesinin tarihini gösteren küçük satır. Veri STALE_AFTER_DAYS'ten
 * eskiyse uyarı rengiyle "eski olabilir" notu eklenir - kaynak (worker ya da
 * GitHub verisi) bozulduğunda kullanıcı eski fiyata güvenmesin diye.
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} prices
 * @returns {string}
 */
function priceFreshnessMarkup(prices) {
  const freshness = getPriceFreshness(prices);
  if (!freshness) return '';
  const warning = freshness.stale
    ? ` - ${freshness.ageDays} gün önceki veri, güncel olmayabilir`
    : '';
  const style = freshness.stale ? 'margin:0 0 8px; color:var(--sda-warning);' : 'margin:0 0 8px;';
  return `<p class="sda-card__label" style="${style}">Fiyat tarihi: ${freshness.newest}${warning}</p>`;
}

/**
 * Bir konteynerdeki `[data-fuel-price-refresh]` düğmesine tıklama
 * dinleyicisi bağlar. Varsayılan davranış fuel-station-cache.js'in TAM
 * (GPS konumuna göre istasyon + fiyat) tazelemesini tetikler - ana Yakıt
 * panelinde bu doğrudur (panel zaten GPS konumuna bağlı). Ama elle il/ilçe
 * seçilen ekranda (bkz. fuel-region-view.js) GPS'in DEĞİL, SEÇİLEN bölgenin
 * tazelenmesi gerekir - bu yüzden çağıran taraf `onRefresh` ile kendi
 * tazeleme mantığını verebilir.
 * @param {HTMLElement} scopeEl
 * @param {() => Promise<void>} [onRefresh]
 */
function bindFuelPriceRefreshButton(scopeEl, onRefresh) {
  const btn = scopeEl.querySelector('[data-fuel-price-refresh]');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Yenileniyor...';
    try {
      await (onRefresh ? onRefresh() : forceRefreshFuelStationCache());
    } finally {
      // Yeniden çizim genelde bu düğmeyi zaten DOM'dan kaldırıp yerine
      // yenisini koyar; ama tazeleme başarısız/gecikmeli olursa kullanıcı
      // kilitli kalmasın diye burada da geri açıyoruz.
      btn.disabled = false;
      btn.innerHTML = `${iconMarkup('refresh', { size: 16 })} Güncelle`;
    }
  });
}

/**
 * @param {string|null} a
 * @param {string|null} b
 * @returns {boolean}
 */
function sameBrand(a, b) {
  if (!a || !b) return false;
  return a.toLocaleLowerCase('tr') === b.toLocaleLowerCase('tr');
}

/**
 * "LPG Sağlayıcı" açılır menüsünün <option> listesini üretir - bilinen
 * sağlayıcılar + "Diğer..." (listede olmayan bir sağlayıcı için elle giriş).
 * Firmanın hâlihazırda bilinen/kayıtlı bir sağlayıcısı varsa (kullanıcı
 * ataması veya varsayılan tablo) o seçili gelir; listede yoksa "Diğer..."
 * seçili gelir ve gerçek değer metin kutusuna yazılır (bkz. lpgSelectChangeHandler).
 * @param {string|null} brand
 * @returns {string}
 */
function lpgProviderOptionsHtml(brand) {
  const current = brand ? getLpgProvider(brand) : null;
  const inKnownList = current && KNOWN_LPG_PROVIDERS.some((p) => p.toLocaleLowerCase('tr') === current.toLocaleLowerCase('tr'));
  const options = KNOWN_LPG_PROVIDERS
    .map((p) => `<option value="${p}" ${inKnownList && p.toLocaleLowerCase('tr') === current.toLocaleLowerCase('tr') ? 'selected' : ''}>${p}</option>`)
    .join('');
  const otherSelected = current && !inKnownList;
  return `${options}<option value="__custom__" ${otherSelected ? 'selected' : ''}>Diğer...</option>`;
}

/**
 * Bir istasyon için gösterilecek markayı belirler - sırasıyla: kullanıcının
 * elle atadığı marka (station-brand-store) > OSM'in kendi "brand" etiketi >
 * istasyon adında geçen markayla fiyat listesi eşleşmesi (ör. adı "Opet
 * Elazığ Merkez" ama brand etiketi eksikse bile Opet olarak çözülür).
 * @param {import('../maps/poi-search.js').PoiResult} poi
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} prices
 * @returns {string|null}
 */
export function resolveStationBrand(poi, prices) {
  const manual = getAssignedBrand(poi);
  if (manual) return manual;
  if (poi.brand) return poi.brand;
  // Ada göre tahmin yalnızca marka TAM KELİME olarak geçiyorsa yapılır; emin olunmazsa marka boş kalır.
  return stationBrandOptions(prices).filter((b) => nameHasBrand(poi.name, b)).sort((a, b) => b.length - a.length)[0] ?? null;
}

/**
 * Seçilebilecek markalar: bölgenin fiyat listesindekiler + bilinen diğer dağıtıcılar (alfabetik).
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} prices
 * @returns {string[]}
 */
export function stationBrandOptions(prices) {
  const listed = [...new Set((prices ?? []).map((p) => p.dagitici))];
  const taken = new Set(listed.flatMap((b) => [normalizeBrandKey(b), resolveBrandVisual(b).key]));
  const extra = BRAND_CATALOG.filter((b) => !taken.has(b.key)).map((b) => b.label);
  return [...listed, ...extra].sort((a, b) => a.localeCompare(b, 'tr'));
}

/**
 * Bölge fiyat tablosundaki LPG kutusunun altında gösterilen küçük sağlayıcı
 * rozetinin markup'ını üretir - fiyat firmanın kendi satırından geliyorsa
 * (viaProvider yok) hiçbir şey gösterilmez (zaten kendi fiyatı); bilinen bir
 * sağlayıcıdan ÖDÜNÇ alınmışsa "(Sağlayıcı Adı)" notu eklenir.
 * @param {{price: number|null, viaProvider: string|null}} lpgResolved
 * @returns {string}
 */
function lpgProviderBadgeMarkup(lpgResolved) {
  if (!lpgResolved.viaProvider) return '';
  return `<span class="sda-card__label" style="display:block; font-size:0.72rem; opacity:0.8; margin-top:2px;">${lpgResolved.viaProvider} fiyatı</span>`;
}

/**
 * "Tümü" + bölgedeki her markanın kendi renginde bir filtre sekmesini çizer.
 * Bir sekmeye dokunmak yalnızca haritadaki/listedeki YAKIN istasyonları
 * filtreler - alttaki "tüm firmalar" fiyat tablosu her zaman TAM kalır.
 * @param {HTMLElement|null} filterEl
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} prices
 * @param {() => void} onChange
 */
function renderBrandFilterTabs(filterEl, prices, onChange) {
  if (!filterEl) return;
  if (prices.length === 0) {
    filterEl.innerHTML = '';
    return;
  }

  const brands = [...new Set(prices.map((p) => p.dagitici))].sort((a, b) => a.localeCompare(b, 'tr'));

  const tabs = [
    { label: 'Tümü', brand: null, color: 'var(--sda-bg-elevated-hover)', textColor: 'var(--sda-text-primary)' },
    ...brands.map((brand) => ({ label: brand, brand, color: brandColor(brand), textColor: '#FFFFFF' })),
  ];

  filterEl.innerHTML = tabs.map((tab) => `
    <button type="button" data-brand-tab="${tab.brand ?? ''}" class="sda-chip"
      aria-current="${selectedBrandFilter === tab.brand}"
      style="background:${selectedBrandFilter === tab.brand ? tab.color : 'var(--sda-bg-elevated)'};
             color:${selectedBrandFilter === tab.brand ? tab.textColor : 'var(--sda-text-muted)'};">
      ${tab.label}
    </button>
  `).join('');

  filterEl.querySelectorAll('[data-brand-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const value = tab.getAttribute('data-brand-tab');
      selectedBrandFilter = value || null;
      fitPending = true;
      onChange();
    });
  });
}

/** Bölgedeki markaların ortanca fiyatı (yoksa null). */
function medianPrice(prices, field) {
  const values = (prices ?? []).map((p) => p[field]).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  return values.length ? values[Math.floor(values.length / 2)] : null;
}

/**
 * Bir istasyonun GÖSTERİLECEK fiyatları: kullanıcının elle girdiği fiyat varsa o, yoksa markanın liste fiyatı.
 * Markası bilinmiyorsa ya da ilçe listesinde yoksa ilçedeki markaların ortanca fiyatı verilir ve `approx` ile işaretlenir (ekranda "≈"); LPG
 * her istasyonda satılmadığından tahmin edilmez.
 * @returns {{approx: boolean, benzin: number|null, motorin: number|null, lpg: number|null, manual: boolean, tarih: string|null, dagitici: string|null, hasAny: boolean}}
 */
export function effectiveStationPrice(poi, brand, prices) {
  const known = brand || resolveStationBrand(poi, prices);
  const price = known ? matchStationByName(prices, known) : null;
  const listLpg = price ? resolveLpgPrice(price.dagitici, price.lpg, prices).price : null;
  const manual = getStationPrice(poi);
  const num = (v) => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null);
  const approx = !manual && !price;
  const eff = {
    approx,
    benzin: manual?.benzin ?? num(price?.benzin) ?? (approx ? medianPrice(prices, 'benzin') : null),
    motorin: manual?.motorin ?? num(price?.motorin) ?? (approx ? medianPrice(prices, 'motorin') : null),
    lpg: manual?.lpg ?? num(listLpg),
    manual: Boolean(manual),
    tarih: manual ? null : (price?.tarih ?? null),
    dagitici: price?.dagitici ?? null,
  };
  return { ...eff, hasAny: eff.benzin !== null || eff.motorin !== null || eff.lpg !== null };
}

/**
 * Yakıt işaretçilerini (markaya göre RENKLİ) ve liste satırlarını çizer.
 * Bir işaretçiye/satıra dokununca marka atama + fiyat modalı açılır.
 * @param {Object} args
 * @param {import('leaflet').Map} args.map
 * @param {import('../maps/poi-search.js').PoiResult[]} args.filtered
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} args.prices
 * @param {HTMLElement|null} args.listEl
 * @param {HTMLElement|null} args.statusEl
 * @param {{il: string, ilce: string}|null} args.location
 * @param {() => void} args.onChange - Marka ataması değişince listeyi yeniden çizmek için.
 */
function renderMarkersAndList({ map, filtered, prices, listEl, statusEl, location, onChange }) {
  fuelMarkers.forEach((m) => map.removeLayer(m));

  fuelMarkers = filtered.slice(0, 15).map((poi) => {
    const brand = resolveStationBrand(poi, prices);
    // Pinin üstünde benzin (+ LPG) fiyatı: navigasyon haritasıyla aynı görünüm; elle girilen fiyat ✎ ile işaretlenir.
    const eff = effectiveStationPrice(poi, brand, prices);
    const fmt = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2).replace('.', ',') : '–');
    const priceTag = eff.benzin || eff.lpg
      ? `<div style="position:absolute;left:50%;top:-32px;transform:translateX(-50%);padding:2px 6px;border-radius:8px;background:#FFD54A;color:#1c1500;font:900 11px/1.15 system-ui,sans-serif;border:1.5px solid ${eff.manual ? '#16a34a' : '#1c1500'};white-space:nowrap;text-align:center">${eff.manual ? '✎ ' : eff.approx ? '≈' : ''}${eff.benzin ? fmt(eff.benzin) : '–'}${eff.lpg ? `<span style="display:block;font-size:10px">LPG ${fmt(eff.lpg)}</span>` : ''}</div>`
      : '';
    const marker = L.marker([poi.lat, poi.lon], {
      icon: L.divIcon({ className: 'sda-brand-marker', html: `<div style="position:relative;width:30px;height:30px">${priceTag}${brandMarkerMarkup(brand)}</div>`, iconSize: [30, 30], iconAnchor: [15, 30] }),
    }).addTo(map);
    marker.on('click', () => openStationModal({ poi, prices, location, onSaved: onChange }));
    return marker;
  });

  if (listEl) {
    if (filtered.length === 0) {
      listEl.innerHTML = '';
    } else {
      listEl.innerHTML = filtered.slice(0, 15).map((poi, index) => {
        const brand = resolveStationBrand(poi, prices);
        const eff = effectiveStationPrice(poi, brand, prices);
        const priceLine = eff.hasAny
          ? `${eff.manual ? '✎ ' : eff.approx ? 'Yaklaşık · ' : ''}Benzin ${eff.benzin ?? '-'} ₺ · Motorin ${eff.motorin ?? '-'} ₺${eff.lpg ? ` · LPG ${eff.lpg} ₺` : ''}`
          : 'Fiyat bilgisi yok';
        return `
          <button type="button" data-fuel-row="${index}" class="sda-card" style="display:flex; align-items:center; gap:10px; width:100%; text-align:left; margin-bottom:6px; border:none;">
            ${brandBadgeMarkup(brand, { size: 34 })}
            <span style="flex:1; min-width:0;">
              <span class="sda-card__value" style="font-size:0.92rem; display:block;">${poi.name}</span>
              <span class="sda-card__label" style="margin:2px 0 0 0; display:block;">${priceLine}</span>
            </span>
            <span class="sda-card__label" style="white-space:nowrap;">${poi.distanceKm.toFixed(1)} km</span>
          </button>
        `;
      }).join('');

      listEl.querySelectorAll('[data-fuel-row]').forEach((row) => {
        row.addEventListener('click', () => {
          const index = Number(row.getAttribute('data-fuel-row'));
          const poi = filtered[index];
          if (!poi) return;
          map.setView([poi.lat, poi.lon], 16);
          openStationModal({ poi, prices, location, onSaved: onChange });
        });
      });
    }
  }

  // Haritayı yalnızca ilk çizimde / kategori ya da marka değişince sığdır; fiyat kaydı, önbellek yenilemesi gibi
  // arka plan yeniden çizimleri kullanıcının yakınlaştırdığı haritayı geri uzaklaştırmasın.
  if (filtered.length > 0 && fitPending) {
    fitPending = false;
    const bounds = L.latLngBounds(filtered.slice(0, 15).map((p) => [p.lat, p.lon]));
    map.fitBounds(bounds, { padding: [32, 32] });
  }

  if (statusEl) {
    statusEl.textContent = filtered.length > 0
      ? `${filtered.length} sonuç bulundu, en yakını ${filtered[0].distanceKm.toFixed(1)} km`
      : 'Bu bölgede OpenStreetMap üzerinde kayıtlı sonuç bulunamadı.';
  }
}

/**
 * Bir istasyona dokununca açılan alt-sayfa: istasyon adı, mevcut çözülen
 * marka, elle marka atama açılır menüsü + Kaydet, ve o markanın güncel
 * fiyat tablosu ("İstasyona tıkla, markayı ildeki firmalardan seç, kaydet"
 * akışı).
 * @param {Object} args
 * @param {import('../maps/poi-search.js').PoiResult} args.poi
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} args.prices
 * @param {{il: string, ilce: string}|null} args.location
 * @param {() => void} args.onSaved - Marka kaydedildikten sonra haritayı/listeyi yeniden çizmek için.
 */
export function openStationModal({ poi, prices, location, onSaved }) {
  // DÜZELTME: `prices` parametresi, bu modalı açan işaretçi HANGİ ANDA
  // oluşturulduysa o andaki fiyat listesinin bir kopyasıdır (closure) -
  // önbellek daha sonra tazelenmiş olsa bile (ör. bir markanın fiyatı biraz
  // geç gelmişse) bu eski kopya değişmez. Marka atama listesi bu yüzden
  // bazen "Bölgedeki Yakıt Fiyatları" tablosunda (her zaman ANLIK önbellekten
  // okur) görünen bir markayı içermeyebiliyordu. Çözüm: pencere açılırken
  // önbellekten TAZE bir okuma yap, doluysa onu kullan.
  const freshCache = getFuelStationCache();
  // Bu diziyi (ilçe-bazlı liste + varsa il geneli genişletmesi) SONRADAN
  // güncelleyebilmek için `let` - province verisi asenkron gelince buraya eklenir.
  let currentPrices = freshCache.prices.length > 0 ? freshCache.prices : prices;

  const currentBrand = resolveStationBrand(poi, currentPrices);

  const bodyHtml = `
    <div style="display:flex; align-items:center; gap:10px; margin-bottom:var(--sda-space-4);">
      <span data-station-badge>${brandBadgeMarkup(currentBrand, { size: 44 })}</span>
      <div>
        <p class="sda-card__value" style="font-size:1rem; margin:0;">${poi.name}</p>
        <p class="sda-card__label" style="margin:2px 0 0 0;">${poi.distanceKm.toFixed(1)} km uzaklıkta</p>
      </div>
    </div>

    <p class="sda-card__label" style="margin-bottom:6px;">Marka</p>
    <div style="display:flex; gap:8px; margin-bottom:4px;">
      <select data-brand-select class="sda-select" style="flex:1;">
        <option value="">Marka seç...</option>
        ${stationBrandOptions(currentPrices).map((b) => `<option value="${b}" ${sameBrand(b, currentBrand) ? 'selected' : ''}>${b}</option>`).join('')}
      </select>
      <button type="button" data-save-brand class="sda-btn sda-btn--primary">Kaydet</button>
    </div>
    <p data-save-feedback class="sda-card__label" style="margin:0 0 var(--sda-space-4) 0; min-height:1em;"></p>

    <p class="sda-card__label" style="margin-bottom:6px;">LPG Sağlayıcı ${currentBrand ? `(${currentBrand})` : ''}</p>
    <div style="display:flex; gap:8px; margin-bottom:4px;">
      <select data-lpg-provider-select class="sda-select" style="flex:1;">
        <option value="">Sağlayıcı seç...</option>
        ${lpgProviderOptionsHtml(currentBrand)}
      </select>
      <button type="button" data-save-lpg-provider class="sda-btn sda-btn--primary">Kaydet</button>
    </div>
    <input type="text" data-lpg-provider-custom class="sda-select" placeholder="Sağlayıcı adı yaz..."
      style="display:none; width:100%; margin-bottom:4px;" />
    <p data-lpg-save-feedback class="sda-card__label" style="margin:0 0 var(--sda-space-4) 0; min-height:1em;"></p>

    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
      <p class="sda-card__label" style="margin:0;">Bu İstasyonun Fiyatı</p>
      <button type="button" data-edit-price-toggle class="sda-btn sda-btn--secondary" aria-label="Fiyatı düzenle" style="padding:4px 12px;">✎ Düzenle</button>
    </div>
    <div data-price-summary class="sda-card__label" style="margin-bottom:6px;"></div>
    <div data-price-editor style="display:none; margin-bottom:var(--sda-space-4);">
      <div style="display:flex; gap:8px; margin-bottom:6px;">
        <input type="text" inputmode="decimal" data-price-benzin class="sda-select" placeholder="Benzin" style="flex:1; min-width:0;" />
        <input type="text" inputmode="decimal" data-price-motorin class="sda-select" placeholder="Motorin" style="flex:1; min-width:0;" />
        <input type="text" inputmode="decimal" data-price-lpg class="sda-select" placeholder="LPG" style="flex:1; min-width:0;" />
      </div>
      <div style="display:flex; gap:8px;">
        <button type="button" data-price-save class="sda-btn sda-btn--primary" style="flex:1;">Kaydet</button>
        <button type="button" data-price-reset class="sda-btn sda-btn--secondary" style="flex:1;">Liste fiyatına dön</button>
      </div>
      <p data-price-feedback class="sda-card__label" style="margin:6px 0 0 0; min-height:1em;"></p>
    </div>

    <p class="sda-card__label" style="margin-bottom:6px;">Güncel Fiyat Tablosu</p>
    <div data-modal-price-list></div>

    <button type="button" data-modal-refuel class="sda-btn sda-btn--secondary" style="width:100%; margin-top:var(--sda-space-4);">
      ${iconMarkup('fuel', { size: 18 })} Yakıt Al
    </button>
    <button type="button" data-remove-station class="sda-btn sda-btn--secondary" style="width:100%; margin-top:8px; color:var(--sda-danger, #d33);">
      Bu istasyon artık yok, kaldır
    </button>
  `;

  openModal({ title: 'Akaryakıt İstasyonu', bodyHtml, onMount: (body) => {
    renderModalPriceList(body.querySelector('[data-modal-price-list]'), currentPrices, currentBrand);
    setupLpgProviderSection(body, currentBrand);

    // Bu istasyon için elle fiyat düzenleme (✎): girilen fiyat liste fiyatının önüne geçer, haritada ✎ ile işaretlenir.
    const fmtP = (v) => (v === null || v === undefined ? '-' : `${Number(v).toFixed(2).replace('.', ',')} ₺`);
    const toNum = (t) => { const n = parseFloat(String(t ?? '').replace(',', '.').trim()); return Number.isFinite(n) ? n : null; };
    const refreshPriceUi = () => {
      const brandNow = body.querySelector('[data-brand-select]')?.value || currentBrand;
      const eff = effectiveStationPrice(poi, brandNow, currentPrices);
      const sum = body.querySelector('[data-price-summary]');
      if (sum) sum.textContent = eff.hasAny ? `${eff.manual ? '✎ Elle girildi · ' : eff.approx ? 'İlçe ortalaması · ' : 'Liste fiyatı · '}Benzin ${fmtP(eff.benzin)} · Motorin ${fmtP(eff.motorin)} · LPG ${fmtP(eff.lpg)}` : 'Bu istasyon için fiyat yok; ✎ ile kendin girebilirsin.';
      const setVal = (sel, v) => { const i = body.querySelector(sel); if (i) i.value = v === null ? '' : String(v).replace('.', ','); };
      setVal('[data-price-benzin]', eff.benzin); setVal('[data-price-motorin]', eff.motorin); setVal('[data-price-lpg]', eff.lpg);
    };
    refreshPriceUi();
    body.querySelector('[data-edit-price-toggle]')?.addEventListener('click', () => {
      const ed = body.querySelector('[data-price-editor]');
      if (ed) ed.style.display = ed.style.display === 'none' ? 'block' : 'none';
    });
    body.querySelector('[data-price-save]')?.addEventListener('click', async () => {
      const v = (sel) => toNum(body.querySelector(sel)?.value);
      const entry = { benzin: v('[data-price-benzin]'), motorin: v('[data-price-motorin]'), lpg: v('[data-price-lpg]') };
      const fb = body.querySelector('[data-price-feedback]');
      if ([entry.benzin, entry.motorin, entry.lpg].some((x) => x !== null && (x < 1 || x > 500))) { if (fb) { fb.textContent = 'Fiyat 1 ile 500 ₺ arasında olmalı.'; fb.style.color = 'var(--sda-danger, #d33)'; } return; }
      await setStationPrice(poi, entry);
      refreshPriceUi();
      if (fb) { fb.textContent = '✓ Fiyat kaydedildi.'; fb.style.color = 'var(--sda-success, #2a9d5c)'; }
      onSaved();
    });
    body.querySelector('[data-price-reset]')?.addEventListener('click', async () => {
      await setStationPrice(poi, {});
      refreshPriceUi();
      const fb = body.querySelector('[data-price-feedback]');
      if (fb) { fb.textContent = 'Liste fiyatına dönüldü.'; fb.style.color = 'var(--sda-success, #2a9d5c)'; }
      onSaved();
    });

    // İlçenin fiyat listesinde olmayan bir marka, ilin BAŞKA bir ilçesinde
    // raporlanıyor olabilir (ör. bir ilçede Opet yoksa ama ilin genelinde
    // varsa). Modal açılışını YAVAŞLATMAMAK için bu genişletme arka planda
    // yapılır; yeni marka bulunursa seçim listesine ve fiyat tablosuna
    // sessizce eklenir.
    if (location?.il) {
      getProvinceFuelPrices(location.il).then((province) => {
        const bilinenler = new Set(currentPrices.map((p) => p.dagitici));
        const secenekler = new Set(stationBrandOptions(currentPrices));
        const yeniler = province.filter((p) => !bilinenler.has(p.dagitici));
        if (yeniler.length === 0) return;

        currentPrices = [...currentPrices, ...yeniler];

        const select = body.querySelector('[data-brand-select]');
        if (select) {
          for (const y of yeniler) {
            if (secenekler.has(y.dagitici)) continue;
            const opt = document.createElement('option');
            opt.value = y.dagitici;
            opt.textContent = `${y.dagitici} (il geneli)`;
            select.appendChild(opt);
          }
        }
        renderModalPriceList(body.querySelector('[data-modal-price-list]'), currentPrices, currentBrand);
      }).catch(() => {}); // Yedek JSON'a da ulaşılamıyorsa sessizce vazgeç - ilçe listesi zaten gösteriliyor.
    }

    body.querySelector('[data-brand-select]')?.addEventListener('change', (event) => {
      setupLpgProviderSection(body, event.target.value || null);
    });

    body.querySelector('[data-save-brand]')?.addEventListener('click', async () => {
      const select = body.querySelector('[data-brand-select]');
      const chosen = select?.value || null;
      if (!chosen) return;

      await assignBrand(poi, chosen);

      // DÜZELTME: onSaved() yalnızca ARKA PLANDAKİ haritayı/listeyi
      // yeniliyordu - bu modal kapanıp yeniden açılmadığı için üstteki
      // rozet ("?") kaydettikten sonra da eskisi gibi kalıyor, kaydetmemiş
      // gibi bir izlenim veriyordu. Şimdi modalın kendi rozeti/fiyat
      // tablosu da YERİNDE güncelleniyor.
      const badgeContainer = body.querySelector('[data-station-badge]');
      if (badgeContainer) badgeContainer.innerHTML = brandBadgeMarkup(chosen, { size: 44 });
      renderModalPriceList(body.querySelector('[data-modal-price-list]'), currentPrices, chosen);

      const feedback = body.querySelector('[data-save-feedback]');
      if (feedback) {
        feedback.textContent = `✓ "${chosen}" olarak kaydedildi.`;
        feedback.style.color = 'var(--sda-success, #2a9d5c)';
      }

      onSaved();
    });

    // Yanlışlıkla dokunulmasın diye ikinci dokunuşta kaldırır.
    body.querySelector('[data-remove-station]')?.addEventListener('click', async (event) => {
      const btn = event.currentTarget;
      if (!btn.dataset.sure) { btn.dataset.sure = '1'; btn.textContent = 'Emin misin? Kaldırmak için tekrar dokun'; return; }
      await removeStation(poi);
      closeModal();
      onSaved();
    });

    body.querySelector('[data-modal-refuel]')?.addEventListener('click', () => {
      const select = body.querySelector('[data-brand-select]');
      const brand = select?.value || currentBrand;
      if (brand) startRefuel(brand);
    });
  } });
}

/**
 * Modal içindeki "LPG Sağlayıcı" bölümünü verilen marka için kurar/yeniler:
 * başlığı, açılır menüyü ve (sağlayıcı listede yoksa) elle giriş kutusunu
 * günceller, ve menü/Kaydet düğmesine olay dinleyicilerini bağlar.
 * "Marka Ata" seçimi değiştikçe (bkz. data-brand-select 'change') YENİDEN
 * çağrılır - çünkü LPG sağlayıcısı istasyona değil, FİRMAYA bağlıdır.
 * @param {HTMLElement} body - Modal gövdesi.
 * @param {string|null} brand - O anda seçili/çözülen dağıtıcı adı.
 */
function setupLpgProviderSection(body, brand) {
  const label = body.querySelector('[data-lpg-provider-select]')?.closest('div')?.previousElementSibling;
  if (label) label.textContent = `LPG Sağlayıcı ${brand ? `(${brand})` : ''}`;

  const select = body.querySelector('[data-lpg-provider-select]');
  const customInput = body.querySelector('[data-lpg-provider-custom]');
  const feedback = body.querySelector('[data-lpg-save-feedback]');
  if (!select || !customInput) return;

  select.innerHTML = `<option value="">Sağlayıcı seç...</option>${lpgProviderOptionsHtml(brand)}`;
  if (feedback) feedback.textContent = '';

  const current = brand ? getLpgProvider(brand) : null;
  const isCustom = select.value === '__custom__';
  customInput.style.display = isCustom ? 'block' : 'none';
  customInput.value = isCustom && current ? current : '';

  select.onchange = () => {
    customInput.style.display = select.value === '__custom__' ? 'block' : 'none';
  };

  const saveBtn = body.querySelector('[data-save-lpg-provider]');
  if (saveBtn) {
    saveBtn.onclick = async () => {
      if (!brand) return;
      const chosen = select.value === '__custom__' ? customInput.value.trim() : select.value;
      if (!chosen) return;

      await assignLpgProvider(brand, chosen);

      if (feedback) {
        feedback.textContent = `✓ "${brand}" için LPG sağlayıcısı "${chosen}" olarak kaydedildi.`;
        feedback.style.color = 'var(--sda-success, #2a9d5c)';
      }
    };
  }
}

/**
 * Modal içindeki fiyat listesini çizer - seçili/çözülen marka en üstte ve
 * vurgulu, diğerleri altında. LPG, firmanın kendi satırında yoksa bilinen
 * sağlayıcısından (bkz. resolveLpgPrice) ödünç gösterilir.
 * @param {HTMLElement|null} listEl
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} prices
 * @param {string|null} highlightBrand
 */
function renderModalPriceList(listEl, prices, highlightBrand) {
  if (!listEl) return;
  const ordered = [...prices].sort((a, b) => {
    const aHi = sameBrand(a.dagitici, highlightBrand) ? -1 : 0;
    const bHi = sameBrand(b.dagitici, highlightBrand) ? -1 : 0;
    return aHi - bHi || (a.benzin ?? Infinity) - (b.benzin ?? Infinity);
  });

  listEl.innerHTML = ordered.map((s) => {
    const lpgResolved = resolveLpgPrice(s.dagitici, s.lpg, prices);
    const lpgText = lpgResolved.price
      ? `${lpgResolved.price}${lpgResolved.viaProvider ? ` (${lpgResolved.viaProvider})` : ''}`
      : '-';
    return `
    <div class="sda-card" style="display:flex; align-items:center; gap:10px; margin-bottom:6px;
      ${sameBrand(s.dagitici, highlightBrand) ? 'border-color:' + brandColor(s.dagitici) + '; border-width:2px;' : ''}">
      ${brandBadgeMarkup(s.dagitici, { size: 30 })}
      <span class="sda-card__value" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:0.9rem;">${s.dagitici}</span>
      <span class="sda-card__label" style="text-align:right;">Benzin ${s.benzin ?? '-'} ₺<br>Motorin ${s.motorin ?? '-'} ₺<br>LPG ${lpgText} ₺</span>
    </div>
  `;
  }).join('');
}

/**
 * "Yakıt Al" akışını başlatır: bir sonraki Yakıt ekranı açılışında bu
 * markanın (son kullanılan yakıt türündeki) fiyatının otomatik dolması için bekleyen
 * seçimi kaydeder ve ekranı değiştirir.
 * @param {string} brand
 */
function startRefuel(brand) {
  setPendingFuelSelection(brand, null);
  navigateTo('fuel');
}

/**
 * Konumun il/ilçesindeki TÜM dağıtıcıların güncel fiyatlarını renkli marka
 * rozetleri, kutulanmış Benzin/Motorin/LPG değerleri ve her satırda bir
 * "Yakıt Al" düğmesiyle gösterir. Favori markalar (varsa) en üstte, geri
 * kalanı fiyata göre (ucuzdan pahalıya) sıralanır. Başlıkta ayrıca "X dk
 * önce güncellendi" notu ve elle yenileme düğmesi bulunur.
 * @param {HTMLElement} priceTableEl
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} stations - Yalnızca benzin!=null olan, GÖSTERİLECEK satırlar.
 * @param {{il: string, ilce: string}} location
 * @param {import('../maps/fuel-price-service.js').FuelStationPrice[]} allPrices - Bölgenin TAM (filtrelenmemiş) listesi - LPG "ödünç fiyat" çözümlemesi için gerekir.
 * @param {number} [fetchedAt]
 * @param {() => Promise<void>} [onRefresh] - "Güncelle" düğmesi için özel tazeleme mantığı (yoksa GPS konumuna göre varsayılan tazeleme kullanılır - bkz. bindFuelPriceRefreshButton).
 */
export function renderRegionPriceTable(priceTableEl, stations, location, allPrices, fetchedAt, onRefresh) {
  const favorites = stations.filter((s) => isFavoriteBrand(s.dagitici))
    .sort((a, b) => a.dagitici.localeCompare(b.dagitici, 'tr'));
  const others = stations.filter((s) => !isFavoriteBrand(s.dagitici))
    .sort((a, b) => (a.benzin ?? Infinity) - (b.benzin ?? Infinity));
  const ordered = [...favorites, ...others];
  const fullList = allPrices ?? stations;

  priceTableEl.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:4px;">
      <p class="sda-card__label" style="margin:0;">${location.il} / ${location.ilce} - Tüm Firmaların Yakıt Fiyatları${lastUpdatedSuffix(fetchedAt)}</p>
      <button type="button" data-fuel-price-refresh class="sda-btn sda-btn--secondary" style="flex-shrink:0; padding:6px 10px; white-space:nowrap;">
        ${iconMarkup('refresh', { size: 16 })} Güncelle
      </button>
    </div>
    ${priceFreshnessMarkup(fullList)}
    ${ordered.map((s) => {
      const lpgResolved = resolveLpgPrice(s.dagitici, s.lpg, fullList);
      return `
      <div class="sda-card sda-card--elevated" style="margin-bottom:10px;">
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:10px;">
          ${brandBadgeMarkup(s.dagitici, { size: 36 })}
          <span class="sda-card__value" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:1rem;">${s.dagitici}</span>
          <button type="button" data-fav-brand="${s.dagitici}" style="background:none; border:none; font-size:1.2rem; padding:0; flex-shrink:0;" aria-label="Favori">
            ${isFavoriteBrand(s.dagitici) ? '⭐' : '☆'}
          </button>
          <button type="button" data-refuel-brand="${s.dagitici}" class="sda-btn sda-btn--secondary" style="padding:6px 10px; flex-shrink:0;" aria-label="Yakıt Al">
            ${iconMarkup('fuel', { size: 18 })}
          </button>
        </div>
        <div style="display:flex; gap:8px;">
          <div class="sda-fuel-box"><span class="sda-fuel-box__label">Benzin</span><span class="sda-fuel-box__value">${s.benzin ?? '-'} ₺</span></div>
          <div class="sda-fuel-box"><span class="sda-fuel-box__label">Motorin</span><span class="sda-fuel-box__value">${s.motorin ?? '-'} ₺</span></div>
          <div class="sda-fuel-box">
            <span class="sda-fuel-box__label">LPG</span><span class="sda-fuel-box__value">${lpgResolved.price ?? '-'} ₺</span>
            ${lpgProviderBadgeMarkup(lpgResolved)}
          </div>
        </div>
      </div>
    `;
    }).join('')}
  `;

  bindFuelPriceRefreshButton(priceTableEl, onRefresh);

  priceTableEl.querySelectorAll('[data-fav-brand]').forEach((starBtn) => {
    starBtn.addEventListener('click', async () => {
      await toggleFavoriteBrand(starBtn.getAttribute('data-fav-brand'));
      renderRegionPriceTable(priceTableEl, stations, location, allPrices, fetchedAt, onRefresh); // favori değişti, yeniden sırala.
    });
  });

  priceTableEl.querySelectorAll('[data-refuel-brand]').forEach((btn) => {
    btn.addEventListener('click', () => startRefuel(btn.getAttribute('data-refuel-brand')));
  });
}
