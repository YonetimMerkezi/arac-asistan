import { initializeApp, getApps } from 'firebase/app';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, doc, getDoc, setDoc, deleteDoc, serverTimestamp, enableNetwork, disableNetwork } from 'firebase/firestore';
import { getFirebaseConfig } from './firebase-config.js';
import { logError, logInfo, logWarn } from '../core/logger.js';

let app = null;
let auth = null;
let db = null;
let user = null;
let initialized = false;
let authUnsubscribe = null;

export async function initFirebaseService() {
  if (initialized) return { enabled: true, user };

  const config = await getFirebaseConfig();
  if (!config) {
    logInfo('firebase', 'Firebase yapılandırılmamış; uygulama yerel/offline çalışıyor.');
    return { enabled: false, user: null };
  }

  try {
    app = getApps()[0] ?? initializeApp(config);
    auth = getAuth(app);
    db = getFirestore(app);
    initialized = true;

    authUnsubscribe = onAuthStateChanged(auth, (nextUser) => {
      user = nextUser ?? null;
    });

    if (!auth.currentUser) await signInAnonymously(auth);
    user = auth.currentUser;

    await enableNetwork(db).catch(() => {});
    await testFirestoreConnection();

    logInfo('firebase', 'Firebase hazır.', { uid: user?.uid });
    return { enabled: true, user };
  } catch (error) {
    initialized = false;
    logError('firebase', 'Firebase başlatılamadı', error);
    return { enabled: false, user: null, error };
  }
}

export function isFirebaseReady() {
  return initialized && !!db && !!auth?.currentUser;
}

export function getFirebaseUser() {
  return user ?? auth?.currentUser ?? null;
}

export async function testFirestoreConnection() {
  if (!initialized || !db) throw new Error('Firestore hazır değil.');

  const uid = getFirebaseUser()?.uid;
  if (!uid) throw new Error('Firebase kullanıcı oturumu yok.');

  const ref = doc(db, 'users', uid, 'meta', 'connection');
  await setDoc(ref, {
    status: 'online',
    checkedAt: serverTimestamp(),
    app: 'smart-drive-ai',
    version: 2,
  }, { merge: true });

  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error('Firestore yazma/okuma testi başarısız.');
  return true;
}

/** Firestore belgesi en çok 1 MB olabilir: yedek bu uzunlukta (karakter) parçalara bölünür. */
const PART_CHARS = 250000;

const syncDoc = (id) => {
  if (!isFirebaseReady()) throw new Error('Firebase bağlı değil.');
  return doc(db, 'users', auth.currentUser.uid, 'sync', id);
};

/**
 * Yedeği parçalara bölüp yazar; ana belge EN SON yazılır, yarıda kesilirse eski yedek sağlam kalır.
 * (Tek belgeye yazmak, birkaç bin GPS noktasından sonra Firestore sınırlarına takılıp eşitlemeyi durduruyordu.)
 */
async function writeSnapshot(id, snapshot, fields) {
  const text = JSON.stringify(snapshot);
  const partKey = `${id}_${Date.now().toString(36)}`;
  const partCount = Math.ceil(text.length / PART_CHARS);
  for (let i = 0; i < partCount; i += 1) {
    await setDoc(syncDoc(`${partKey}_${i}`), { text: text.slice(i * PART_CHARS, (i + 1) * PART_CHARS) });
  }
  const previous = (await getDoc(syncDoc(id))).data();
  await setDoc(syncDoc(id), { version: 4, ...fields, partKey, partCount }, { merge: false });
  for (let i = 0; i < (previous?.partCount ?? 0); i += 1) {
    await deleteDoc(syncDoc(`${previous.partKey}_${i}`)).catch(() => {});
  }
}

async function readSnapshot(data) {
  if (!data?.partKey) return data?.payload ?? null; // eski tek belgelik biçim
  const parts = [];
  for (let i = 0; i < data.partCount; i += 1) {
    const part = await getDoc(syncDoc(`${data.partKey}_${i}`));
    if (!part.exists()) throw new Error('Bulut yedeği eksik (parça bulunamadı).');
    parts.push(part.data().text);
  }
  return JSON.parse(parts.join(''));
}

export async function uploadSnapshot(snapshot, signature = null) {
  const now = new Date().toISOString();
  await writeSnapshot('current', snapshot, {
    schemaVersion: snapshot?.formatVersion ?? 1,
    updatedAt: serverTimestamp(),
    clientUpdatedAt: now,
    signature: signature ?? null,
  });
  return { ok: true, clientUpdatedAt: now, signature };
}

export async function downloadSnapshot() {
  const snap = await getDoc(syncDoc('current'));
  if (!snap.exists()) return null;

  const data = snap.data();
  return {
    payload: await readSnapshot(data),
    clientUpdatedAt: data?.clientUpdatedAt ?? null,
    schemaVersion: data?.schemaVersion ?? 1,
    signature: data?.signature ?? null,
  };
}

/**
 * Çakışma halinde mevcut bulut sürümünü kaybetmemek için ayrı bir belgeye alır.
 * Böylece yerel sürüm kazanırken eski bulut verisi de geri döndürülebilir.
 */
export async function saveConflictSnapshot(snapshot, signature = null) {
  const id = `conflict_${Date.now()}`;
  await writeSnapshot(id, snapshot, { createdAt: serverTimestamp(), signature: signature ?? null });
  return id;
}

export async function setFirebaseNetwork(online) {
  if (!db) return;
  try {
    if (online) await enableNetwork(db);
    else await disableNetwork(db);
  } catch (error) {
    logWarn('firebase', online ? 'Ağ açılamadı' : 'Offline moda geçilemedi', error);
  }
}

export function disposeFirebaseService() {
  authUnsubscribe?.();
  authUnsubscribe = null;
  app = null;
  auth = null;
  db = null;
  user = null;
  initialized = false;
}
