/**
 * fuel-view.js
 * ---------------------------------------------------------------------------
 * "Yakıt & Bakım" ekranı: yakıt alım kaydı + fiyat grafiği, bakım kalemleri
 * listesi (süresi dolanlar vurgulanır).
 * ---------------------------------------------------------------------------
 */

import { addFuelPurchase, listFuelPurchases, updateFuelPurchase, deleteFuelPurchase } from '../data/fuel-repository.js';
import { addMaintenanceItem, listMaintenanceItems, updateMaintenanceItem, deleteMaintenanceItem } from '../data/maintenance-repository.js';
import { getMaintenanceStatus, maintenanceText, getDueDate, addMonths } from '../maintenance/maintenance-status.js';
import { computeFuelStats } from '../fuel/fuel-stats.js';
import { hasNotificationPermission, requestNotificationPermission } from '../core/notifications.js';
import { clearMaintenanceAlert, syncReminders } from '../maintenance/maintenance-reminder.js';
import { escapeHtml } from '../core/html.js';
import { onViewChange } from '../core/view-router.js';
import { getEstimatedOdometerKm, setOdometerBaseline } from '../fuel/odometer-estimator.js';
import { getFuelStationCache, onFuelStationCacheUpdate, forceRefreshFuelStationCache } from '../maps/fuel-station-cache.js';
import { registerRefreshHandler } from '../core/refresh-registry.js';
import { consumePendingFuelSelection } from '../core/pending-fuel-selection.js';
import { openFuelRegionPicker } from './fuel-region-view.js';
import { renderRegionPriceTable } from './navigation-fuel-panel.js';
import { logWarn } from '../core/logger.js';

const LAST_FUEL_KEY = 'sda.fuel.last-type';
const FUEL_LABELS = { lpg: 'LPG', benzin: 'Benzin', motorin: 'Motorin' };

/** Bitiş tarihiyle takip edilen kalemler ve olağan yenileme süreleri (ay). */
const DATED_MONTHS = { inspection: 24, insurance: 12, kasko: 12, emission: 24 };

/** @type {{value: string, label: string}[]} Bakım kalemi türleri (spesifikasyondaki liste). */
const MAINTENANCE_TYPES = [
  { value: 'oil', label: 'Yağ Değişimi' },
  { value: 'filter', label: 'Filtre' },
  { value: 'timing_belt', label: 'Triger' },
  { value: 'tires', label: 'Lastik Değişimi' },
  { value: 'inspection', label: 'Muayene' },
  { value: 'insurance', label: 'Sigorta' },
  { value: 'kasko', label: 'Kasko' },
  { value: 'emission', label: 'Egzoz Emisyonu' },
];

/**
 * Yakıt & Bakım görünümünü başlatır.
 */
export function initFuelView() {
  const container = document.querySelector('[data-view="fuel"]');
  if (!container) {
    logWarn('fuel-view', 'Yakıt & Bakım konteyneri bulunamadı');
    return;
  }

  container.innerHTML = `
    <h3 style="margin:4px 0;">Yakıt</h3>
    <button type="button" data-open-region-picker class="sda-btn sda-btn--secondary" style="width:100%; margin-bottom:12px;">
      📍 İl/İlçe Seç - Başka Bölgenin Fiyatlarını Gör
    </button>
    <form data-fuel-form class="sda-card" style="display:grid; gap:8px; margin-bottom:16px;">
      <p data-fuel-form-title hidden style="margin:0; font-weight:700;">Yakıt kaydını düzenle</p>
      <label class="sda-card__label">Alış tarihi
        <input name="date" type="date" required style="padding:8px; width:100%; box-sizing:border-box;">
      </label>
      <select name="station" data-station-select style="padding:8px;">
        <option value="">İstasyon seç (fiyat otomatik dolsun)...</option>
      </select>
      <select name="fuelType" data-fuel-type-select style="padding:8px;">
        <option value="lpg" selected>LPG</option>
        <option value="benzin">Benzin</option>
        <option value="motorin">Motorin</option>
      </select>
      <label class="sda-card__label">Birim fiyat (₺/L)
        <input name="pricePerLiter" type="number" step="0.01" data-price-input placeholder="İstasyon yoksa elle girin" style="padding:8px; width:100%; box-sizing:border-box;">
      </label>
      <label class="sda-card__label">Litre
        <input name="liters" type="number" step="0.01" placeholder="" required style="padding:8px; width:100%; box-sizing:border-box;">
      </label>
      <label class="sda-card__label">Tutar (₺)
        <input name="amount" type="number" step="0.01" placeholder="" required style="padding:8px; width:100%; box-sizing:border-box;">
      </label>
      <label class="sda-card__label">Kilometre
        <input name="odometer" type="number" step="1" placeholder="Göstergedeki kilometre (tüketim için)" style="padding:8px; width:100%; box-sizing:border-box;">
      </label>
      <label style="display:flex; align-items:center; gap:8px; font-size:.9rem;"><input name="fullTank" type="checkbox" checked style="width:20px; height:20px;"> Depo doldu</label>
      <p data-last-odometer-hint class="sda-card__label" style="margin:0;"></p>
      <button type="submit" data-fuel-submit class="sda-nav-btn" style="background:var(--sda-accent-soft);">Kaydet</button>
      <button type="button" data-fuel-cancel hidden class="sda-btn sda-btn--secondary">Vazgeç</button>
    </form>
    <div data-fuel-stats class="sda-card" style="margin-bottom:16px;"></div>
    <div data-fuel-chart-box hidden style="position:relative; height:160px; margin-bottom:16px;"><canvas data-fuel-chart></canvas></div>
    <div data-fuel-list style="margin-bottom:24px;"></div>

    <h3 style="margin:4px 0;">Bölgedeki Yakıt Fiyatları</h3>
    <div data-fuel-price-list style="margin-bottom:24px;"></div>

    <h3 style="margin:4px 0;">Bakım</h3>
    <form data-odometer-form class="sda-card" style="display:grid; gap:8px; margin-bottom:12px;">
      <p data-odometer-text class="sda-card__label" style="margin:0;"></p>
      <div style="display:flex; gap:8px;">
        <input name="km" type="number" step="1" min="1" required inputmode="numeric" placeholder="Göstergedeki kilometre" aria-label="Göstergedeki kilometre" style="padding:8px; flex:1; min-width:0;">
        <button type="submit" class="sda-nav-btn" style="background:var(--sda-accent-soft);">Kaydet</button>
      </div>
    </form>
    <form data-maintenance-form class="sda-card" style="display:grid; gap:8px; margin-bottom:16px;">
      <select name="type" style="padding:8px;">
        ${MAINTENANCE_TYPES.map((t) => `<option value="${t.value}">${t.label}</option>`).join('')}
      </select>
      <label class="sda-card__label"><span data-date-label>Son yapıldığı tarih</span>
        <input name="lastDoneDate" type="date" style="padding:8px; width:100%; box-sizing:border-box;">
      </label>
      <div data-interval-fields style="display:grid; gap:8px;">
      <input name="lastDoneKm" type="number" step="1" placeholder="Son yapılan km (opsiyonel)" style="padding:8px;">
      <input name="intervalKm" type="number" step="1" placeholder="Aralık (km, opsiyonel)" style="padding:8px;">
      <input name="intervalMonths" type="number" step="1" placeholder="Aralık (ay, opsiyonel)" style="padding:8px;">
      </div>
      <button type="submit" class="sda-nav-btn" style="background:var(--sda-accent-2-soft);">Ekle</button>
    </form>
    <button type="button" data-allow-notifications hidden class="sda-btn sda-btn--secondary" style="width:100%; margin-bottom:12px;">Hatırlatma bildirimlerine izin ver</button>
    <div data-maintenance-list></div>
  `;

  bindFuelForm(container);
  bindMaintenanceForm(container);
  bindOdometerForm(container);
  bindListActions(container);
  void renderFuelSection(container);
  renderFuelPriceList(container);

  // "Kaydırarak yenile" - istasyon/fiyat önbelleğini tazeler VE yakıt
  // kayıt listesi/grafiğini yeniden çizer.
  registerRefreshHandler('fuel', async () => {
    await forceRefreshFuelStationCache();
    await renderFuelSection(container);
    renderFuelPriceList(container);
  });
  void renderMaintenanceSection(container);
  populateStationSelect(container);
  onFuelStationCacheUpdate(() => renderFuelPriceList(container));
  // Yolculuklarla birlikte tahmini km de ilerler: ekran her açıldığında güncel gösterilir.
  onViewChange((view) => {
    if (view !== 'fuel') return;
    void renderFuelSection(container);
    void renderMaintenanceSection(container);
  });
}

/**
 * ÖNBELLEKTEN (uygulama açılışından beri arka planda tutulan, periyodik
 * güncellenen fiyat listesi - bkz. maps/fuel-station-cache.js) "İstasyon
 * seç" açılır menüsünü ANINDA doldurur - ayrıca canlı ağ isteği beklemez.
 * Bir istasyon VE yakıt türü (Benzin/Motorin/LPG) seçilince, o türün
 * birim fiyatı × litre otomatik "Tutar" alanına yazılır.
 * @param {HTMLElement} container
 */
function populateStationSelect(container) {
  const select = container.querySelector('[data-station-select]');
  container.querySelector('[data-open-region-picker]')?.addEventListener('click', openFuelRegionPicker);
  const fuelTypeSelect = container.querySelector('[data-fuel-type-select]');
  if (!select) return;

  const cached = getFuelStationCache();
  const withPrice = cached.prices.filter((s) => s.benzin != null || s.motorin != null || s.lpg != null);

  const rebuildOptions = () => {
    const fuelType = fuelTypeSelect?.value ?? 'lpg';
    const eligible = withPrice.filter((s) => s[fuelType] != null);
    const chosen = select.selectedOptions[0]?.dataset.brand;
    select.innerHTML = '<option value="">İstasyon seç (fiyat otomatik dolsun)...</option>'
      + eligible.map((s, i) => `<option value="${i}" data-brand="${escapeHtml(s.dagitici)}">${escapeHtml(s.dagitici)} - ${s[fuelType]} ₺/L</option>`).join('');
    // Fiyatlar arka planda yenilenince kullanıcının seçtiği istasyon kaybolmasın.
    const again = chosen ? eligible.findIndex((s) => s.dagitici === chosen) : -1;
    if (again !== -1) select.value = String(again);
    return eligible;
  };

  let eligibleStations = rebuildOptions();

  const priceInput = container.querySelector('[data-price-input]');
  const litersInput = container.querySelector('input[name="liters"]');
  const amountInput = container.querySelector('input[name="amount"]');

  /**
   * @returns {number|null} Kullanılacak birim fiyat: "Birim Fiyat" alanına
   * kullanıcı elle bir şey yazmışsa ONU (istasyon verisi gelmediğinde de
   * hesaplama çalışsın diye), yazılmamışsa seçili istasyonun fiyatını döndürür.
   */
  const currentPricePerLiter = () => {
    const manuel = parseFloat(priceInput?.value);
    if (manuel > 0) return manuel;
    const station = select.value === '' ? null : eligibleStations[Number(select.value)];
    const fuelType = fuelTypeSelect?.value ?? 'lpg';
    return station?.[fuelType] ?? null;
  };

  // İKİ YÖNLÜ hesap: litre girilince tutar, TUTAR girilince de litre
  // otomatik hesaplanır. Programatik `.value =` ataması 'input' olayını
  // TETİKLEMEDİĞİ için (yalnızca kullanıcı yazınca tetiklenir) iki yönlü
  // dinleyici sonsuz döngüye girmez - her biri yalnızca DİĞER alanı yazar.
  const recalcAmountFromLiters = () => {
    const pricePerLiter = currentPricePerLiter();
    const liters = parseFloat(litersInput.value);
    if (pricePerLiter && liters) {
      amountInput.value = (pricePerLiter * liters).toFixed(2);
    }
  };

  const recalcLitersFromAmount = () => {
    const pricePerLiter = currentPricePerLiter();
    const amount = parseFloat(amountInput.value);
    if (pricePerLiter && amount) {
      litersInput.value = (amount / pricePerLiter).toFixed(2);
    }
  };

  // Son kullanılan yakıt türü hatırlanır.
  try {
    const last = localStorage.getItem(LAST_FUEL_KEY);
    if (fuelTypeSelect && last && [...fuelTypeSelect.options].some((o) => o.value === last)) {
      fuelTypeSelect.value = last;
      eligibleStations = rebuildOptions();
    }
  } catch { /* önemsiz */ }

  fuelTypeSelect?.addEventListener('change', () => {
    try { localStorage.setItem(LAST_FUEL_KEY, fuelTypeSelect.value); } catch { /* önemsiz */ }
    eligibleStations = rebuildOptions();
    // Önceki yakıtın fiyatı alanda kalıp yeni yakıta uygulanmasın.
    const price = eligibleStations[Number(select.value)]?.[fuelTypeSelect.value];
    if (priceInput) priceInput.value = select.value !== '' && price != null ? price : '';
    recalcAmountFromLiters();
  });
  select.addEventListener('change', () => {
    // İstasyon seçilince birim fiyatı "Birim Fiyat" alanına da yazar - hem
    // görünür olsun hem kullanıcı isterse üzerine yazıp değiştirebilsin.
    const station = select.value === '' ? null : eligibleStations[Number(select.value)];
    const fuelType = fuelTypeSelect?.value ?? 'lpg';
    const fiyat = station?.[fuelType];
    if (priceInput && fiyat != null) priceInput.value = fiyat;
    recalcAmountFromLiters();
  });
  priceInput?.addEventListener('input', recalcAmountFromLiters);
  // Kayıt düzenlenirken litre ve tutar birbirini değiştirmez; birim fiyat ikisinden bulunur.
  const syncPrice = () => {
    const [liters, amount] = [parseFloat(litersInput.value), parseFloat(amountInput.value)];
    if (priceInput && liters > 0 && amount > 0) priceInput.value = (amount / liters).toFixed(2);
  };
  litersInput.addEventListener('input', () => (editingPurchase ? syncPrice() : recalcAmountFromLiters()));
  amountInput.addEventListener('input', () => (editingPurchase ? syncPrice() : recalcLitersFromAmount()));

  // Harita/İstasyon ekranındaki "Yakıt Al" düğmesinden gelen bekleyen bir
  // seçim varsa (bkz. core/pending-fuel-selection.js), yakıt türünü ve
  // istasyonu ONA göre önceden seçip birim fiyatı hemen uygular - kullanıcı
  // yalnızca litre girip Kaydet'e basar.
  const applyPending = () => {
    const pending = consumePendingFuelSelection();
    if (!pending) return;
    if (fuelTypeSelect && pending.fuelType) fuelTypeSelect.value = pending.fuelType;
    eligibleStations = rebuildOptions();
    const fuelType = fuelTypeSelect?.value ?? 'lpg';
    const wanted = pending.brand.toLocaleLowerCase('tr');
    const matchIndex = eligibleStations.findIndex((s) => s.dagitici.toLocaleLowerCase('tr') === wanted);
    if (matchIndex === -1) return;
    select.value = String(matchIndex);
    if (priceInput) priceInput.value = eligibleStations[matchIndex][fuelType];
    recalcAmountFromLiters();
  };
  applyPending();
  onViewChange((view) => { if (view === 'fuel') applyPending(); });

  // Önbellek arka planda tazelendiğinde (periyodik/konum değişimi) listeyi
  // sessizce güncel tut - kullanıcı formu açık bırakmış olsa bile.
  onFuelStationCacheUpdate(() => {
    const newCached = getFuelStationCache();
    withPrice.length = 0;
    withPrice.push(...newCached.prices.filter((s) => s.benzin != null || s.motorin != null || s.lpg != null));
    eligibleStations = rebuildOptions();
  });
}

/**
 * @param {HTMLElement} container
 */
function bindFuelForm(container) {
  const form = container.querySelector('[data-fuel-form]');
  if (!form) return;
  resetFuelForm(container);
  container.querySelector('[data-fuel-cancel]').addEventListener('click', () => resetFuelForm(container));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const liters = parseFloat(data.get('liters'));
    const amount = parseFloat(data.get('amount'));
    const odometer = data.get('odometer') ? parseFloat(data.get('odometer')) : null;
    if (!(liters > 0) || !(amount > 0)) return;

    const purchase = {
      purchased_at: purchaseTime(data.get('date'), editingPurchase),
      liters,
      amount,
      odometer_km: odometer,
      price_per_liter: amount / liters,
      fuel_type: data.get('fuelType'),
      full_tank: data.get('fullTank') === 'on',
    };
    if (editingPurchase) await updateFuelPurchase(editingPurchase.id, purchase);
    else await addFuelPurchase(purchase);

    if (odometer && odometer !== editingPurchase?.odometer_km) {
      await setOdometerBaseline(odometer, purchase.purchased_at);
      void renderMaintenanceSection(container);
    }

    resetFuelForm(container);
    await renderFuelSection(container);
  });
}

/** @type {import('../data/fuel-repository.js').FuelPurchase|null} Formda düzenlenen kayıt; null: yeni kayıt. */
let editingPurchase = null;

/** Yerel tarihi tarih kutusunun biçiminde (YYYY-AA-GG) verir. */
function toDateInput(time) {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Seçilen günün zamanı: gün değişmediyse kayıttaki saat, bugünse şu an, geçmiş günse öğlen. */
function purchaseTime(date, existing) {
  if (existing && toDateInput(existing.purchased_at) === date) return existing.purchased_at;
  if (!date || toDateInput(Date.now()) === date) return Date.now();
  return new Date(`${date}T12:00:00`).getTime();
}

function setFuelFormMode(container, purchase) {
  editingPurchase = purchase;
  container.querySelector('[data-fuel-form-title]').hidden = !purchase;
  container.querySelector('[data-fuel-cancel]').hidden = !purchase;
  container.querySelector('[data-fuel-submit]').textContent = purchase ? 'Güncelle' : 'Kaydet';
}

/** Formu yeni kayda hazırlar; seçili yakıt türü kalır, tarih bugündür. */
function resetFuelForm(container) {
  const form = container.querySelector('[data-fuel-form]');
  const fuelType = form.elements.fuelType.value;
  form.reset();
  form.elements.fuelType.value = fuelType;
  form.elements.date.max = toDateInput(Date.now());
  form.elements.date.value = toDateInput(Date.now());
  setFuelFormMode(container, null);
}

/** Kaydı forma doldurur; "Güncelle" ile aynı kayıt değişir. */
async function editFuelPurchase(container, id) {
  const purchase = (await listFuelPurchases(1000)).find((p) => p.id === id);
  if (!purchase) return;
  resetFuelForm(container);
  const f = container.querySelector('[data-fuel-form]').elements;
  if (purchase.fuel_type && purchase.fuel_type !== f.fuelType.value) {
    f.fuelType.value = purchase.fuel_type;
    f.fuelType.dispatchEvent(new Event('change')); // istasyon listesi bu yakıtın fiyatlarıyla kurulsun
  }
  f.date.value = toDateInput(purchase.purchased_at);
  f.pricePerLiter.value = (purchase.amount / purchase.liters).toFixed(2);
  f.liters.value = purchase.liters;
  f.amount.value = purchase.amount;
  f.odometer.value = purchase.odometer_km ?? '';
  f.fullTank.checked = Boolean(purchase.full_tank);
  setFuelFormMode(container, purchase);
  container.querySelector('[data-fuel-form]').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/**
 * Bölgenin (mevcut il/ilçenin) güncel yakıt fiyat listesini EKRANIN ALTINDA
 * SABİT bir liste olarak gösterir - yakındaki istasyonlar (POI/harita)
 * bulunamasa bile fiyat verisi geldiyse burada görünmeye devam eder (POI
 * araması ile fiyat listesi cache'te birbirinden bağımsız iki alan - bkz.
 * maps/fuel-station-cache.js).
 * @param {HTMLElement} container
 */
function renderFuelPriceList(container) {
  const listEl = container.querySelector('[data-fuel-price-list]');
  if (!listEl) return;

  const { prices, location, fetchedAt } = getFuelStationCache();

  if (!prices || prices.length === 0) {
    listEl.innerHTML = '<p class="sda-card__label">Bu bölge için fiyat verisi henüz yok.</p>';
    return;
  }

  const withPrice = prices.filter((p) => p.benzin != null);
  if (!location || withPrice.length === 0) {
    listEl.innerHTML = '<p class="sda-card__label">Bu bölge için fiyat verisi bulunamadı.</p>';
    return;
  }
  renderRegionPriceTable(listEl, withPrice, location, prices, fetchedAt);
}

/**
 * @param {HTMLElement} container
 */
async function renderFuelSection(container) {
  const purchases = await listFuelPurchases();

  renderFuelStats(container.querySelector('[data-fuel-stats]'), computeFuelStats(purchases));

  const hintEl = container.querySelector('[data-last-odometer-hint]');
  if (hintEl) {
    const km = await getEstimatedOdometerKm();
    hintEl.textContent = km != null ? `Son bilinen (tahmini) km: ${Math.round(km).toLocaleString('tr-TR')} km` : '';
  }

  const canvas = container.querySelector('[data-fuel-chart]');
  const chartBox = container.querySelector('[data-fuel-chart-box]');
  if (chartBox) chartBox.hidden = purchases.length < 2; // tek kayıtla çizgi olmaz
  // Grafik kitaplığı yalnızca çizilecekse yüklenir.
  if (canvas && purchases.length >= 2) (await import('../charts/fuel-chart.js')).renderFuelPriceChart(canvas, purchases);

  const listEl = container.querySelector('[data-fuel-list]');
  if (!listEl) return;

  if (purchases.length === 0) {
    listEl.innerHTML = '<p class="sda-card__label">Henüz yakıt kaydı yok.</p>';
    return;
  }

  listEl.innerHTML = purchases.map((p) => `
    <div class="sda-card" style="margin-bottom:8px; display:flex; align-items:center; gap:8px;">
      <div style="flex:1; min-width:0;">
      <p class="sda-card__label">${new Date(p.purchased_at).toLocaleDateString('tr-TR')}${FUEL_LABELS[p.fuel_type] ? ` · ${FUEL_LABELS[p.fuel_type]}` : ''}${p.odometer_km ? ` · ${Math.round(p.odometer_km).toLocaleString('tr-TR')} km` : ''}</p>
      <p class="sda-card__value" style="font-size:1rem;">${p.liters.toFixed(1)} L · ${p.amount.toFixed(2)} ₺ · ${(p.amount / p.liters).toFixed(2)} ₺/L</p>
      </div>
      <div style="display:grid; gap:6px;">
        <button type="button" data-edit-fuel="${p.id}" class="sda-btn sda-btn--secondary sda-btn--sm">Düzenle</button>
        <button type="button" data-delete-fuel="${p.id}" class="sda-btn sda-btn--danger sda-btn--sm">Sil</button>
      </div>
    </div>
  `).join('');
}

/**
 * @param {HTMLElement} container
 */
function bindMaintenanceForm(container) {
  const form = container.querySelector('[data-maintenance-form]');
  const syncFields = () => {
    const dated = form.elements.type.value in DATED_MONTHS;
    form.querySelector('[data-date-label]').textContent = dated ? 'Bitiş tarihi' : 'Son yapıldığı tarih';
    form.querySelector('[data-interval-fields]').style.display = dated ? 'none' : 'grid';
    form.elements.lastDoneDate.required = dated;
  };
  form?.elements.type.addEventListener('change', syncFields);
  container.querySelector('[data-allow-notifications]')?.addEventListener('click', async (event) => {
    if (await requestNotificationPermission()) await syncReminders();
    else window.alert('İzin verilmedi. Telefon Ayarları > Uygulamalar > Smart Drive AI > Bildirimler bölümünden açabilirsiniz.');
    event.target.hidden = await hasNotificationPermission();
  });

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const type = data.get('type');
    const typeInfo = MAINTENANCE_TYPES.find((t) => t.value === type);
    const date = data.get('lastDoneDate') ? new Date(`${data.get('lastDoneDate')}T12:00:00`) : new Date();

    if (type in DATED_MONTHS) {
      const months = DATED_MONTHS[type];
      await addMaintenanceItem({
        type, label: typeInfo?.label ?? type, last_done_date: addMonths(date, -months).getTime(), interval_months: months,
      });
      form.reset();
      syncFields();
      await afterMaintenanceChange(container);
      return;
    }

    const lastDoneKm = data.get('lastDoneKm') ? parseFloat(data.get('lastDoneKm')) : null;
    const intervalKm = data.get('intervalKm') ? parseFloat(data.get('intervalKm')) : null;
    const intervalMonths = data.get('intervalMonths') ? parseInt(data.get('intervalMonths'), 10) : null;
    if (!intervalKm && !intervalMonths) {
      window.alert('Km ya da ay aralığından en az birini girin.');
      return;
    }

    await addMaintenanceItem({
      type,
      label: typeInfo?.label ?? type,
      last_done_km: lastDoneKm,
      last_done_date: date.getTime(),
      interval_km: intervalKm,
      interval_months: intervalMonths,
      notes: null,
    });

    form.reset();
    await afterMaintenanceChange(container);
  });
}

/**
 * @param {HTMLElement} container
 */
async function renderMaintenanceSection(container) {
  const [items, odometerKm] = await Promise.all([listMaintenanceItems(), getEstimatedOdometerKm()]);
  const odometerText = container.querySelector('[data-odometer-text]');
  if (odometerText) {
    odometerText.textContent = odometerKm != null
      ? `Tahmini kilometre: ${Math.round(odometerKm).toLocaleString('tr-TR')} km (kayıtlı yolculuklarla ilerler)`
      : 'Bakıma kalan km hesaplansın diye aracın kilometresini bir kez girin.';
  }
  const listEl = container.querySelector('[data-maintenance-list]');
  if (!listEl) return;

  const allow = container.querySelector('[data-allow-notifications]');
  if (allow) allow.hidden = items.length === 0 || await hasNotificationPermission();
  if (items.length === 0) {
    listEl.innerHTML = '<p class="sda-card__label">Henüz bakım kalemi yok.</p>';
    return;
  }

  listEl.innerHTML = items.map((item) => {
    const status = getMaintenanceStatus(item, odometerKm);
    return `
      <div class="sda-card" style="margin-bottom:8px; ${status.due ? 'border-color: var(--sda-danger);' : ''}">
        <p class="sda-card__label">${escapeHtml(item.label)}</p>
        <p class="sda-card__value" style="font-size:1rem; ${status.due ? 'color: var(--sda-danger);' : ''}">${maintenanceText(status)}</p>
        ${getDueDate(item) ? `<p class="sda-card__label">Son gün: ${getDueDate(item).toLocaleDateString('tr-TR')}</p>` : ''}
        <div style="display:flex; gap:8px; margin-top:8px;">
          <button type="button" data-done-maintenance="${item.id}" class="sda-btn sda-btn--secondary sda-btn--sm">${item.type in DATED_MONTHS ? 'Bugün yenilendi' : 'Bugün yapıldı'}</button>
          <button type="button" data-delete-maintenance="${item.id}" class="sda-btn sda-btn--danger sda-btn--sm">Sil</button>
        </div>
      </div>
    `;
  }).join('');
}

/** Kalemler değişince liste ve telefon bildirimleri birlikte yenilenir; ilk kalemde bildirim izni istenir. */
async function afterMaintenanceChange(container) {
  if (!await hasNotificationPermission()) await requestNotificationPermission();
  await renderMaintenanceSection(container);
  await syncReminders();
}

/** Depodan depoya gerçek tüketim, km maliyeti ve bu ayki harcama. */
function renderFuelStats(el, { consumption, costPerKm, monthAmount }) {
  if (!el) return;
  const num = (v, digits) => v.toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const rows = [
    ...consumption.map((c) => [`Gerçek tüketim (${FUEL_LABELS[c.fuelType] ?? c.fuelType})`, `${num(c.average, 1)} L/100 km`, `Son depo: ${num(c.last, 1)}`]),
    ...(costPerKm !== null ? [['Km başına yakıt', `${num(costPerKm, 2)} ₺`, '']] : []),
    ...(monthAmount > 0 ? [['Bu ay yakıta', `${num(monthAmount, 0)} ₺`, '']] : []),
  ];
  const hint = consumption.length ? '' : '<p class="sda-card__label" style="margin:0;">Gerçek tüketim için depoyu iki kez doldurup her seferinde kilometreyi yazın.</p>';
  el.innerHTML = rows.map(([label, value, note]) => `
    <div style="display:flex; justify-content:space-between; align-items:baseline; gap:8px; margin-bottom:6px;">
      <span style="font-size:.9rem;">${label}${note ? `<br><small style="color:var(--sda-text-muted);">${note}</small>` : ''}</span>
      <strong style="white-space:nowrap;">${value}</strong>
    </div>`).join('') + hint;
}

/** Göstergedeki gerçek km: bakım hesabının başlangıç noktası. */
function bindOdometerForm(container) {
  const form = container.querySelector('[data-odometer-form]');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const km = parseFloat(new FormData(form).get('km'));
    if (!(km > 0)) return;
    await setOdometerBaseline(km);
    form.reset();
    await renderMaintenanceSection(container);
  });
}

/** Yakıt ve bakım listelerindeki "Sil" / "Bugün yapıldı" düğmeleri. */
function bindListActions(container) {
  container.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-edit-fuel], [data-delete-fuel], [data-delete-maintenance], [data-done-maintenance]');
    if (!button) return;
    const { editFuel, deleteFuel, deleteMaintenance, doneMaintenance } = button.dataset;
    if (editFuel) {
      await editFuelPurchase(container, Number(editFuel));
      return;
    }
    if (deleteFuel) {
      if (!window.confirm('Bu yakıt kaydı silinsin mi?')) return;
      await deleteFuelPurchase(Number(deleteFuel));
      if (editingPurchase?.id === Number(deleteFuel)) resetFuelForm(container);
      await renderFuelSection(container);
      return;
    }
    if (deleteMaintenance) {
      if (!window.confirm('Bu bakım kalemi silinsin mi?')) return;
      await deleteMaintenanceItem(Number(deleteMaintenance));
      await clearMaintenanceAlert(Number(deleteMaintenance));
    } else {
      if (!window.confirm('Bakım bugün yapıldı olarak işaretlensin mi?')) return;
      const km = await getEstimatedOdometerKm();
      await updateMaintenanceItem(Number(doneMaintenance), {
        last_done_date: Date.now(),
        ...(km != null ? { last_done_km: Math.round(km) } : {}),
      });
      await clearMaintenanceAlert(Number(doneMaintenance));
    }
    await afterMaintenanceChange(container);
  });
}
