/**
 * settings-update-panel.js
 * ---------------------------------------------------------------------------
 * Ayarlar ekranındaki "Uygulama Güncellemesi" bölümü + açılışta (12 saatte
 * bir) yeni sürüm bildirimi. Mantık core/app-updater.js'te.
 * ---------------------------------------------------------------------------
 */

import { APP_BUILD, checkForUpdate, checkForUpdateIfDue, downloadAndInstall } from '../core/app-updater.js';
import { openModal } from './components/modal.js';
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

  checkButton?.addEventListener('click', async () => {
    checkButton.disabled = true;
    installButton.hidden = true;
    setStatus('Denetleniyor...');
    try {
      const info = await checkForUpdate();
      if (info.available) {
        pending = info;
        installButton.hidden = false;
        installButton.textContent = `#${info.build} sürümünü indir ve kur`;
        setStatus(`Yeni sürüm var: #${info.build}${info.notes ? ` - ${info.notes.split('\n')[0]}` : ''}`);
      } else {
        setStatus(info.build ? 'Uygulama güncel.' : 'Henüz yayınlanmış bir sürüm bulunamadı.');
      }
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
    progressEl.hidden = false;
    barEl.style.width = '0%';
    setStatus('İndiriliyor...');
    try {
      const result = await downloadAndInstall(pending, (percent) => {
        barEl.style.width = `${percent}%`;
        setStatus(`İndiriliyor... %${percent}`);
      });
      if (result.status === 'needs-permission') {
        setStatus('Açılan ekranda "Bu kaynaktan izin ver"i açın, sonra geri dönüp tekrar basın.');
      } else if (result.status === 'browser') {
        setStatus('İndirme tarayıcıda başladı; bitince bildirimden dosyaya dokunup kurun.');
      } else {
        setStatus('Kurulum ekranı açıldı; "Güncelle"ye basın.');
      }
    } catch (error) {
      logError('settings-update-panel', 'Güncelleme indirilemedi', error);
      setStatus('İndirme başarısız oldu. Tekrar deneyin.');
    } finally {
      installButton.disabled = false;
      progressEl.hidden = true;
    }
  });
}

/**
 * Açılışta (12 saatte bir) yeni sürüm denetler; varsa sade bir bildirim modalı açar.
 */
export function startUpdateAutoCheck() {
  setTimeout(async () => {
    const info = await checkForUpdateIfDue();
    if (!info) return;
    openModal({
      title: 'Yeni sürüm var',
      bodyHtml: `
        <p style="margin:0 0 8px;">Smart Drive AI #${info.build} yayınlandı (yüklü: #${info.currentBuild}).</p>
        ${info.notes ? `<p class="sda-card__label" style="margin:0 0 12px;">${info.notes.split('\n')[0]}</p>` : ''}
        <div style="display:flex; gap:8px;">
          <button type="button" data-update-later class="sda-nav-btn" style="flex:1;">Sonra</button>
          <button type="button" data-update-now class="sda-btn sda-btn--primary" style="flex:1;">Şimdi Güncelle</button>
        </div>
        <p data-update-modal-status class="sda-card__label" style="min-height:1em; margin-top:8px;"></p>
      `,
      onMount: (body, { close }) => {
        const status = body.querySelector('[data-update-modal-status]');
        body.querySelector('[data-update-later]')?.addEventListener('click', close);
        body.querySelector('[data-update-now]')?.addEventListener('click', async (event) => {
          event.currentTarget.disabled = true;
          try {
            const result = await downloadAndInstall(info, (p) => { status.textContent = `İndiriliyor... %${p}`; });
            status.textContent = result.status === 'needs-permission'
              ? 'Açılan ekranda izin verip tekrar deneyin.'
              : 'Kurulum ekranı açıldı.';
          } catch (error) {
            logError('settings-update-panel', 'Güncelleme indirilemedi', error);
            status.textContent = 'İndirme başarısız oldu. Ayarlar > Uygulama Güncellemesi\'nden deneyin.';
          } finally {
            event.currentTarget.disabled = false;
          }
        });
      },
    });
  }, 8000);
}
