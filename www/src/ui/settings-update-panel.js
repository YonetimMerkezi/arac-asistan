/**
 * settings-update-panel.js
 * ---------------------------------------------------------------------------
 * Ayarlar ekranındaki "Uygulama Güncellemesi" bölümü ve yeni sürüm çıkınca her
 * ekranda görünen "Güncelle" çubuğu. Mantık core/app-updater.js'te.
 * ---------------------------------------------------------------------------
 */

import { APP_BUILD, checkForUpdate, onUpdateInfo, startAutoUpdateChecks, downloadAndInstall } from '../core/app-updater.js';
import { escapeHtml } from '../core/html.js';
import { logError } from '../core/logger.js';

/** @returns {string} Ayarlar HTML'ine eklenecek bölüm. */
export function updatePanelMarkup() {
  return `
    <div class="sda-set-row">
      <div class="sda-set-row__text"><p class="sda-set-row__title">Yüklü sürüm</p></div>
      <span class="sda-set-row__value">${APP_BUILD > 0 ? `#${APP_BUILD}` : 'yerel derleme'}</span>
    </div>
    <div class="sda-set-row" style="border-top:1px solid var(--sda-hairline);">
      <button type="button" data-update-check class="sda-btn sda-btn--secondary sda-btn--block">Güncellemeyi denetle</button>
      <button type="button" data-update-install class="sda-btn sda-btn--primary sda-btn--block" hidden>İndir ve kur</button>
    </div>
    <div data-update-progress hidden class="sda-set-progress">
      <div data-update-progress-bar style="height:100%; width:0%; background:var(--sda-accent);"></div>
    </div>
    <p data-update-status class="sda-set-note"></p>
  `;
}

/**
 * @param {HTMLElement} container
 */
export function bindUpdatePanel(container) {
  const checkButton = container.querySelector('[data-update-check]');
  const installButton = container.querySelector('[data-update-install]');
  const statusEl = container.querySelector('[data-update-status]');
  const progressEl = container.querySelector('[data-update-progress]');
  const barEl = container.querySelector('[data-update-progress-bar]');
  /** @type {import('../core/app-updater.js').UpdateInfo|null} */
  let pending = null;

  const setStatus = (text) => { if (statusEl) statusEl.textContent = text; };

  const showInfo = (info) => {
    pending = info.available ? info : null;
    installButton.hidden = !info.available;
    if (info.available) {
      installButton.textContent = `#${info.build} sürümünü indir ve kur`;
      setStatus(`Yeni sürüm var: #${info.build}${info.notes ? ` - ${info.notes.split('\n')[0]}` : ''}`);
    } else {
      setStatus(info.build ? 'Uygulama güncel.' : 'Henüz yayınlanmış bir sürüm bulunamadı.');
    }
  };
  onUpdateInfo(showInfo);

  checkButton?.addEventListener('click', async () => {
    checkButton.disabled = true;
    installButton.hidden = true;
    setStatus('Denetleniyor...');
    try {
      await checkForUpdate(); // sonucu showInfo gösterir
    } catch (error) {
      logError('settings-update-panel', 'Güncelleme denetimi başarısız', error);
      setStatus('Denetlenemedi. İnternet bağlantınızı kontrol edin.');
    } finally {
      checkButton.disabled = false;
    }
  });

  installButton?.addEventListener('click', async () => {
    if (!pending) return;
    installButton.disabled = true;
    await install(pending, (message, percent) => {
      setStatus(message);
      progressEl.hidden = percent === undefined;
      barEl.style.width = `${percent ?? 0}%`;
    });
    installButton.disabled = false;
  });
}

/**
 * Otomatik denetimi başlatır; yeni sürüm bulununca her ekranda üst başlığın altında "Güncelle" düğmeli çubuk çıkar.
 */
export function startUpdateAutoCheck() {
  let dismissedBuild = 0;
  onUpdateInfo((info) => {
    if (!info.available || info.build === dismissedBuild || document.querySelector('.sg-update')) return;
    const bar = document.createElement('div');
    bar.className = 'sg-update';
    bar.setAttribute('role', 'status');
    bar.innerHTML = `
      <p>Yeni sürüm hazır: #${info.build}<small>${escapeHtml(info.notes.split('\n')[0])}</small></p>
      <button type="button" data-update-now>Güncelle</button>
      <button type="button" data-update-later aria-label="Şimdi değil">✕</button>`;
    const text = bar.querySelector('small');
    const button = bar.querySelector('[data-update-now]');
    bar.querySelector('[data-update-later]').addEventListener('click', () => { dismissedBuild = info.build; bar.remove(); });
    button.addEventListener('click', async () => {
      button.disabled = true;
      await install(info, (message, percent) => {
        text.textContent = message;
        button.textContent = percent === undefined ? 'Güncelle' : `%${percent}`;
      });
      button.disabled = false;
    });
    document.querySelector('#app-root > main')?.prepend(bar);
  });
  startAutoUpdateChecks();
}

/** İndirir ve kurulumu açar; durumu kısa metinle bildirir. Ayarlar paneli ve üst çubuk ortak kullanır. */
async function install(info, report) {
  report('İndiriliyor...', 0);
  try {
    const { status } = await downloadAndInstall(info, (percent) => report(`İndiriliyor... %${percent}`, percent));
    report({
      'needs-permission': 'Açılan ekranda "Bu kaynaktan izin ver"i açın, sonra geri dönüp tekrar basın.',
      browser: 'İndirme tarayıcıda başladı; bitince bildirimden dosyaya dokunup kurun.',
      'installer-opened': 'Kurulum ekranı açıldı; "Güncelle"ye basın.',
    }[status]);
  } catch (error) {
    logError('settings-update-panel', 'Güncelleme indirilemedi', error);
    report('İndirme başarısız oldu. Tekrar deneyin.');
  }
}
