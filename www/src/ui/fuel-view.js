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
import { iconMarkup } from './icons.js';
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

/** Yakıt / Fiyatlar / Bakım bölümleri arasında geçer. */
function showTab(container, name) {
  container.querySelectorAll('[data-fuel-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.fuelTab === name)));
  container.querySelectorAll('[data-fuel-page]').forEach((p) => { p.hidden = p.dataset.fuelPage !== name; });
  container.scrollTop = 0;
}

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
    <div class="sg-tabs" role="tablist">
      <button type="button" class="sg-tab" role="tab" data-fuel-tab="fuel" aria-selected="true">Yakıt</button>
      <button type="button" class="sg-tab" role="tab" data-fuel-tab="prices" aria-selected="false">Fiyatlar</button>
      <button type="button" class="sg-tab" role="tab" data-fuel-tab="care" aria-selected="false">Bakım</button>
    </div>

    <section data-fuel-page="fuel">
      <div data-fuel-stats class="sg-hero"></div>
      <button type="button" data-fuel-open class="sg-main">${iconMarkup('add', { size: 22 })} Yakıt ekle</button>
      <form data-fuel-form hidden class="sg-card sg-form">
        <h4 data-fuel-form-title class="sg-wide">Yakıt ekle</h4>
        <div data-fuel-pick class="sg-pick sg-wide" role="group" aria-label="Yakıt türü">
          ${Object.entries(FUEL_LABELS).map(([value, label]) => `<button type="button" data-fuel-pick-value="${value}">${label}</button>`).join('')}
        </div>
        <select name="fuelType" data-fuel-type-select hidden>
          <option value="lpg" selected>LPG</option>
          <option value="benzin">Benzin</option>
          <option value="motorin">Motorin</option>
        </select>
        <label class="sg-field">Tarih
          <input name="date" type="date" required>
        </label>
        <label class="sg-field">İstasyon
          <select name="station" data-station-select><option value="">Seçin</option></select>
        </label>
        <label class="sg-field sg-wide">Birim fiyat (₺/L)
          <input name="pricePerLiter" type="number" step="any" min="0" inputmode="decimal" data-price-input placeholder="İstasyon seçince dolar ya da elle yazın">
        </label>
        <label class="sg-field">Tutar (₺)
          <input name="amount" type="number" step="any" min="0" inputmode="decimal" required>
        </label>
        <label class="sg-field">Litre
          <input name="liters" type="number" step="any" min="0" inputmode="decimal" required>
        </label>
        <label class="sg-field sg-wide">Göstergedeki kilometre
          <input name="odometer" type="number" step="1" min="0" inputmode="numeric" placeholder="Gerçek tüketim için yazın">
        </label>
        <p data-last-odometer-hint class="sg-hero__note sg-wide" style="margin:-6px 0 0;"></p>
        <label class="sg-check sg-wide"><input name="fullTank" type="checkbox" checked> Depo doldu</label>
        <button type="button" data-fuel-cancel class="sg-main sg-soft">Vazgeç</button>
        <button type="submit" data-fuel-submit class="sg-main">Kaydet</button>
      </form>
      <div data-fuel-chart-box hidden>
        <p class="sg-title">Litre fiyatı</p>
        <div class="sg-card"><div style="position:relative; height:160px;"><canvas data-fuel-chart></canvas></div></div>
      </div>
      <div data-fuel-list></div>
    </section>

    <section data-fuel-page="prices" hidden>
      <button type="button" data-open-region-picker class="sg-main sg-soft">${iconMarkup('location', { size: 20 })} Başka il ya da ilçe seç</button>
      <div data-fuel-price-list></div>
    </section>

    <section data-fuel-page="care" hidden>
      <form data-odometer-form class="sg-hero">
        <div data-odometer-text></div>
        <div class="sg-inline" style="margin-top:14px;">
          <input name="km" type="number" step="1" min="1" required inputmode="numeric" placeholder="Göstergedeki kilometre" aria-label="Göstergedeki kilometre">
          <button type="submit" class="sg-main">Kaydet</button>
        </div>
      </form>
      <button type="button" data-care-open class="sg-main">${iconMarkup('add', { size: 22 })} Bakım ekle</button>
      <form data-maintenance-form hidden class="sg-card sg-form">
        <h4 class="sg-wide">Bakım ekle</h4>
        <label class="sg-field">Tür
          <select name="type">${MAINTENANCE_TYPES.map((t) => `<option value="${t.value}">${t.label}</option>`).join('')}</select>
        </label>
        <label class="sg-field"><span data-date-label>Son yapıldığı tarih</span>
          <input name="lastDoneDate" type="date">
        </label>
        <label class="sg-field" data-interval-field>Son yapılan km
          <input name="lastDoneKm" type="number" step="1" inputmode="numeric" placeholder="İsteğe bağlı">
        </label>
        <label class="sg-field" data-interval-field>Kaç km'de bir
          <input name="intervalKm" type="number" step="1" inputmode="numeric" placeholder="10000">
        </label>
        <label class="sg-field sg-wide" data-interval-field>Kaç ayda bir
          <input name="intervalMonths" type="number" step="1" inputmode="numeric" placeholder="12">
        </label>
        <button type="button" data-care-cancel class="sg-main sg-soft">Vazgeç</button>
        <button type="submit" class="sg-main">Ekle</button>
      </form>
      <button type="button" data-allow-notifications hidden class="sg-main sg-soft">Hatırlatma bildirimlerine izin ver</button>
      <div data-maintenance-list></div>
    </section>
  `;

  container.querySelectorAll('[data-fuel-tab]').forEach((b) => b.addEventListener('click', () => showTab(container, b.dataset.fuelTab)));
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
    select.innerHTML = '<option value="">Seçin</option>'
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

  // Birim fiyat + (tutar ya da litre) girilir, diğeri hesaplanır. Birim fiyat sonradan değişirse en son elle yazılan
  // alan korunur, öbürü yenilenir. Kodla yapılan `.value =` ataması 'input' olayı doğurmaz, döngü olmaz.
  const recalc = () => {
    const price = currentPricePerLiter();
    if (!price) return;
    if (lastTypedField === 'amount') {
      const amount = parseFloat(amountInput.value);
      if (amount > 0) litersInput.value = (amount / price).toFixed(2);
    } else {
      const liters = parseFloat(litersInput.value);
      if (liters > 0) amountInput.value = (price * liters).toFixed(2);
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

  const syncPick = () => container.querySelectorAll('[data-fuel-pick-value]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.fuelPickValue === fuelTypeSelect.value));
  });
  container.querySelectorAll('[data-fuel-pick-value]').forEach((b) => b.addEventListener('click', () => {
    fuelTypeSelect.value = b.dataset.fuelPickValue;
    fuelTypeSelect.dispatchEvent(new Event('change'));
  }));
  syncPick();

  fuelTypeSelect?.addEventListener('change', () => {
    syncPick();
    try { localStorage.setItem(LAST_FUEL_KEY, fuelTypeSelect.value); } catch { /* önemsiz */ }
    eligibleStations = rebuildOptions();
    // Önceki yakıtın fiyatı alanda kalıp yeni yakıta uygulanmasın.
    const price = eligibleStations[Number(select.value)]?.[fuelTypeSelect.value];
    if (priceInput) priceInput.value = select.value !== '' && price != null ? price : '';
    recalc();
  });
  select.addEventListener('change', () => {
    // İstasyon seçilince birim fiyatı "Birim Fiyat" alanına da yazar - hem
    // görünür olsun hem kullanıcı isterse üzerine yazıp değiştirebilsin.
    const station = select.value === '' ? null : eligibleStations[Number(select.value)];
    const fuelType = fuelTypeSelect?.value ?? 'lpg';
    const fiyat = station?.[fuelType];
    if (priceInput && fiyat != null) priceInput.value = fiyat;
    recalc();
  });
  priceInput?.addEventListener('input', recalc);
  litersInput.addEventListener('input', () => { lastTypedField = 'liters'; recalc(); });
  amountInput.addEventListener('input', () => { lastTypedField = 'amount'; recalc(); });

  // Harita/İstasyon ekranındaki "Yakıt Al" düğmesinden gelen bekleyen bir
  // seçim varsa (bkz. core/pending-fuel-selection.js), yakıt türünü ve
  // istasyonu ONA göre önceden seçip birim fiyatı hemen uygular - kullanıcı
  // yalnızca litre girip Kaydet'e basar.
  const applyPending = () => {
    const pending = consumePendingFuelSelection();
    if (!pending) return;
    showTab(container, 'fuel');
    openFuelForm(container);
    if (fuelTypeSelect && pending.fuelType) { fuelTypeSelect.value = pending.fuelType; syncPick(); }
    eligibleStations = rebuildOptions();
    const fuelType = fuelTypeSelect?.value ?? 'lpg';
    const wanted = pending.brand.toLocaleLowerCase('tr');
    const matchIndex = eligibleStations.findIndex((s) => s.dagitici.toLocaleLowerCase('tr') === wanted);
    if (matchIndex === -1) return;
    select.value = String(matchIndex);
    if (priceInput) priceInput.value = eligibleStations[matchIndex][fuelType];
    recalc();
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
  container.querySelector('[data-fuel-cancel]').addEventListener('click', () => closeFuelForm(container));
  container.querySelector('[data-fuel-open]').addEventListener('click', () => openFuelForm(container));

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

    closeFuelForm(container);
    await renderFuelSection(container);
  });
}

/** @type {'liters'|'amount'} Elle en son yazılan alan; öbürü hesaplanır. */
let lastTypedField = 'liters';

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
  lastTypedField = 'liters';
  container.querySelector('[data-fuel-form-title]').textContent = purchase ? 'Yakıt kaydını düzenle' : 'Yakıt ekle';
  container.querySelector('[data-fuel-submit]').textContent = purchase ? 'Güncelle' : 'Kaydet';
}

function openFuelForm(container) {
  container.querySelector('[data-fuel-form]').hidden = false;
  container.querySelector('[data-fuel-open]').hidden = true;
}

function closeFuelForm(container) {
  resetFuelForm(container);
  container.querySelector('[data-fuel-form]').hidden = true;
  container.querySelector('[data-fuel-open]').hidden = false;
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
  openFuelForm(container);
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
    listEl.innerHTML = '<div class="sg-list"><p class="sg-empty">Henüz yakıt kaydı yok. İlk alımınızı "Yakıt ekle" ile kaydedin.</p></div>';
    return;
  }

  // Aylara göre gruplanır; başlıkta ayın toplamı.
  const months = new Map();
  for (const p of purchases) {
    const key = new Date(p.purchased_at).toLocaleDateString('tr-TR', { month: 'long', year: 'numeric' });
    if (!months.has(key)) months.set(key, []);
    months.get(key).push(p);
  }
  listEl.innerHTML = [...months].map(([month, rows]) => `
    <p class="sg-title">${month}<small>${trNumber(rows.reduce((t, p) => t + p.amount, 0), 0)} ₺ · ${trNumber(rows.reduce((t, p) => t + p.liters, 0), 1)} L</small></p>
    <div class="sg-list">${rows.map((p) => `
      <div class="sg-row">
        <div class="sg-row__body">
          <p class="sg-row__top"><span>${trNumber(p.amount, 2)} ₺</span><span>${trNumber(p.liters, 2)} L</span></p>
          <p class="sg-row__sub">${new Date(p.purchased_at).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' })} · ${trNumber(p.amount / p.liters, 2)} ₺/L${p.odometer_km ? ` · ${trNumber(p.odometer_km, 0)} km` : ''}</p>
          ${FUEL_LABELS[p.fuel_type] ? `<span class="sg-tag">${FUEL_LABELS[p.fuel_type]}</span>` : ''}${p.fuel_type && !p.full_tank ? ' <span class="sg-tag">Kısmi</span>' : ''}
        </div>
        <button type="button" class="sg-icon" data-edit-fuel="${p.id}" aria-label="Kaydı düzenle">${iconMarkup('edit', { size: 20 })}</button>
        <button type="button" class="sg-icon sg-icon--danger" data-delete-fuel="${p.id}" aria-label="Kaydı sil">${iconMarkup('delete', { size: 20 })}</button>
      </div>`).join('')}
    </div>`).join('');
}

/** Türkçe biçimli sayı (1.234,50). */
function trNumber(value, digits) {
  return value.toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * @param {HTMLElement} container
 */
function bindMaintenanceForm(container) {
  const form = container.querySelector('[data-maintenance-form]');
  const syncFields = () => {
    const dated = form.elements.type.value in DATED_MONTHS;
    form.querySelector('[data-date-label]').textContent = dated ? 'Bitiş tarihi' : 'Son yapıldığı tarih';
    form.querySelectorAll('[data-interval-field]').forEach((el) => { el.hidden = dated; });
    form.elements.lastDoneDate.required = dated;
  };
  const openButton = container.querySelector('[data-care-open]');
  const setOpen = (open) => { form.hidden = !open; openButton.hidden = open; };
  openButton.addEventListener('click', () => setOpen(true));
  container.querySelector('[data-care-cancel]').addEventListener('click', () => { form.reset(); syncFields(); setOpen(false); });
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
      setOpen(false);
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
    syncFields();
    setOpen(false);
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
    odometerText.innerHTML = `
      <p class="sg-hero__label">Tahmini kilometre</p>
      <p class="sg-hero__value">${odometerKm != null ? trNumber(Math.round(odometerKm), 0) : '—'} <small>km</small></p>
      <p class="sg-hero__note">${odometerKm != null ? 'Kayıtlı yolculuklarla ilerler; ara sıra göstergeden düzeltin.' : 'Bakıma kalan km hesaplansın diye aracın kilometresini bir kez girin.'}</p>`;
  }
  const listEl = container.querySelector('[data-maintenance-list]');
  if (!listEl) return;

  const allow = container.querySelector('[data-allow-notifications]');
  if (allow) allow.hidden = items.length === 0 || await hasNotificationPermission();
  if (items.length === 0) {
    listEl.innerHTML = '<div class="sg-list"><p class="sg-empty">Henüz bakım kaydı yok. Yağ, muayene ya da sigorta ekleyin; zamanı gelmeden haber verilir.</p></div>';
    return;
  }

  listEl.innerHTML = items.map((item) => {
    const status = getMaintenanceStatus(item, odometerKm);
    const left = remainingShare(item, status);
    return `
      <div class="sg-card">
        <p class="sg-row__top"><span>${escapeHtml(item.label)}</span></p>
        <p class="sg-row__sub" style="${status.due ? 'color:var(--sda-danger); font-weight:700;' : ''}">${maintenanceText(status)}${getDueDate(item) ? ` · Son gün ${getDueDate(item).toLocaleDateString('tr-TR')}` : ''}</p>
        ${left === null ? '' : `<div class="sg-bar ${status.due ? 'is-due' : left < 0.15 ? 'is-near' : ''}"><i style="width:${status.due ? 100 : Math.round(left * 100)}%"></i></div>`}
        <div class="sg-actions">
          <button type="button" data-done-maintenance="${item.id}" class="sg-main sg-soft">${item.type in DATED_MONTHS ? 'Bugün yenilendi' : 'Bugün yapıldı'}</button>
          <button type="button" data-delete-maintenance="${item.id}" class="sg-icon sg-icon--danger" aria-label="Bakımı sil">${iconMarkup('delete', { size: 20 })}</button>
        </div>
      </div>
    `;
  }).join('');
}

/** Bakım ömründen kalan oran (0-1): km ve süreden hangisi azsa. Hesaplanamıyorsa null. */
function remainingShare(item, { kmRemaining, daysRemaining }) {
  const shares = [];
  if (kmRemaining !== null) shares.push(kmRemaining / item.interval_km);
  if (daysRemaining !== null) shares.push(daysRemaining / (item.interval_months * 30.4));
  return shares.length ? Math.min(1, Math.max(0, Math.min(...shares))) : null;
}

/** Kalemler değişince liste ve telefon bildirimleri birlikte yenilenir; ilk kalemde bildirim izni istenir. */
async function afterMaintenanceChange(container) {
  if (!await hasNotificationPermission()) await requestNotificationPermission();
  await renderMaintenanceSection(container);
  await syncReminders();
}

/** Üst kart: depodan depoya gerçek tüketim, km maliyeti ve bu ayki harcama. */
function renderFuelStats(el, { consumption, costPerKm, monthAmount }) {
  if (!el) return;
  const [main, ...others] = [...consumption].sort((a, b) => b.km - a.km);
  const fact = (label, value) => `<div class="sg-fact"><span>${label}</span><strong>${value}</strong></div>`;
  el.innerHTML = `
    <p class="sg-hero__label">Gerçek tüketim${main ? ` · ${FUEL_LABELS[main.fuelType] ?? main.fuelType}` : ''}</p>
    <p class="sg-hero__value">${main ? trNumber(main.average, 1) : '—'} <small>L/100 km</small></p>
    ${main ? '' : '<p class="sg-hero__note">Hesaplanması için depoyu iki kez doldurup her seferinde kilometreyi yazın.</p>'}
    <div class="sg-facts">
      ${fact('Bu ay', `${trNumber(monthAmount, 0)} ₺`)}
      ${fact('Km başına', costPerKm === null ? '—' : `${trNumber(costPerKm, 2)} ₺`)}
      ${fact('Son depo', main ? `${trNumber(main.last, 1)} L` : '—')}
      ${others.map((c) => fact(FUEL_LABELS[c.fuelType] ?? c.fuelType, `${trNumber(c.average, 1)} L`)).join('')}
    </div>`;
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
      if (editingPurchase?.id === Number(deleteFuel)) closeFuelForm(container);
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
