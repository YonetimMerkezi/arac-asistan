/**
 * speed-warning.js
 * ---------------------------------------------------------------------------
 * Hız sınırının SESLİ bildirimi (uygulamadaki tek yer).
 *
 * Limiti kendisi aramaz: ekrandaki tabelada gösterilen limit neyse (bkz.
 * navigation-drive-view.js, updateLimit) sesli uyarı da onu kullanır. Eskiden
 * burada ayrı bir arama yapılıyordu; yön bilgisi olmadığından yan yolun limiti
 * okunabiliyor, indirme gecikince de geride kalmış konumların limiti söyleniyordu.
 *
 *  - Limit DEĞİŞİNCE bilgi verir ("Hız sınırı saatte 70 kilometre.")
 *  - Limit AŞILINCA uyarır; aşım sürerse aralıklarla yineler.
 * Bip uyarısı (core/beeper.js) aynı limit ve aynı yavaşlama süresiyle buradan beslenir.
 * ---------------------------------------------------------------------------
 */

import { speak } from '../voice/tts.js';
import { updateSpeedBeep } from '../core/beeper.js';

/** @type {number} GPS dalgalanması payı: hız limitin bu kadar (km/h) üstüne çıkınca aşım sayılır. */
export const OVER_TOLERANCE_KMH = 3;

/** @type {number} Aşım uyarısından sonra, limitin bu kadar (km/h) altına dönülünce uyarının sıfırlanması. */
const VIOLATION_RESET_MARGIN_KMH = 5;

/** @type {number} Yeni limit bu süre (ms) değişmeden kalınca geçerli sayılır (kavşakta yan yolun anlık limiti okunmasın). */
const SETTLE_MS = 1500;

/** @type {number} Limit değişince sürücüye yavaşlaması için tanınan süre (ms). */
const SLOWDOWN_GRACE_MS = 6000;

/** @type {number} Aşım sürerken uyarının yinelenme aralığı (ms). */
const REPEAT_MS = 25000;

/** @type {number} Farklı bir tahmini limit bu süre (ms) geçerli kaldıysa, eski limite dönüş yeniden duyurulur. */
const ESTIMATE_FORGET_MS = 10000;

/** @type {{limit: number|null, since: number}} En son bildirilen limit ve ne zamandır değişmediği. */
let candidate = { limit: null, since: 0 };

/** @type {number|null} Geçerli (oturmuş) limit. */
let settledLimit = null;

/** @type {number|null} */
let lastAnnouncedLimit = null;

/** @type {boolean} Bu limit için aşım uyarısı verildi mi. */
let violationActive = false;

/** @type {number} */
let lastWarnedAt = 0;

/** @type {number} */
let graceUntil = 0;

/** Seslendirme metni. "Limit 30." yazılırsa ses motoru "otuzuncu" diye sıra sayısı okur; birimle birlikte söylenir. */
export const spokenLimit = (limit) => `saatte ${limit} kilometre`;

/**
 * Her konumda, ekranda geçerli olan limitle çağrılır.
 * @param {{limit: number|null, estimated?: boolean, speedKmh: number, repeat?: boolean}} state
 *   limit: şu an DOĞRULANMIŞ limit (bilinmiyorsa null: hiçbir uyarı verilmez); repeat: aşım sürerken yinelensin mi.
 */
export function updateSpeedWarning({ limit, estimated = false, speedKmh, repeat = true }) {
  const now = Date.now();
  if (limit !== candidate.limit) candidate = { limit, since: now };
  if (limit === null || now - candidate.since < SETTLE_MS) {
    if (limit === null) updateSpeedBeep({ limit: null, speedKmh, tolerance: OVER_TOLERANCE_KMH });
    return;
  }

  if (limit !== settledLimit) {
    settledLimit = limit;
    violationActive = false; // yeni yol kesimi, aşım durumu sıfırlanır
    graceUntil = now + SLOWDOWN_GRACE_MS;
  }
  // Limit düştüğünde yavaşlama süresi dolana kadar aşım bipi çalmaz.
  const slowing = now < graceUntil && speedKmh > limit + OVER_TOLERANCE_KMH;
  updateSpeedBeep({ limit: slowing ? null : limit, speedKmh, tolerance: OVER_TOLERANCE_KMH });

  if (limit !== lastAnnouncedLimit) {
    if (!estimated) {
      lastAnnouncedLimit = limit;
      void speak(`Hız sınırı ${spokenLimit(limit)}.`);
    } else if (now - candidate.since > ESTIMATE_FORGET_MS) {
      lastAnnouncedLimit = null;
    }
  }

  if (speedKmh > limit + OVER_TOLERANCE_KMH) {
    if (now < graceUntil) return;
    if (violationActive && !(repeat && now - lastWarnedAt > REPEAT_MS)) return;
    violationActive = true;
    lastWarnedAt = now;
    void speak(`Hız sınırını aştınız. Sınır ${spokenLimit(limit)}.`);
  } else if (violationActive && speedKmh <= limit - VIOLATION_RESET_MARGIN_KMH) {
    violationActive = false;
  }
}
