// 加密與儲存：主密碼 → PBKDF2-SHA256 → AES-GCM 256 金鑰。
// 每張卡（含卡面照片）各自加密後存在這支手機的 IndexedDB，不會傳到任何伺服器。

const enc = new TextEncoder();
const dec = new TextDecoder();

export const PBKDF2_ITERATIONS = 600000;
const DB_NAME = 'cardvault';
const DB_VERSION = 1;
const CHECK_TEXT = 'cardvault-ok';

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function newId() {
  return Array.from(randomBytes(8), b => b.toString(16).padStart(2, '0')).join('');
}

export async function deriveKey(password, salt, iterations = PBKDF2_ITERATIONS) {
  const base = await crypto.subtle.importKey(
    'raw', enc.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']);
}

// aad 把密文綁定到卡片 id，避免密文被搬到別的紀錄
export async function encryptJSON(key, obj, aad = '') {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    key, enc.encode(JSON.stringify(obj)));
  return { iv, ct: new Uint8Array(ct) };
}

export async function decryptJSON(key, rec, aad = '') {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: rec.iv, additionalData: enc.encode(aad) },
    key, rec.ct);
  return JSON.parse(dec.decode(pt));
}

// ---------- IndexedDB ----------

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('cards')) db.createObjectStore('cards', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('交易中止'));
  });
}

export async function getMeta(k) {
  const db = await openDB();
  return reqP(db.transaction('meta').objectStore('meta').get(k));
}

export async function setMeta(k, value) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ k, ...value });
  return txDone(tx);
}

export async function hasVault() {
  return !!(await getMeta('vault'));
}

// ---------- 保險箱 ----------

export async function createVault(password, cards = []) {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt);
  const check = await encryptJSON(key, { t: CHECK_TEXT }, 'check');
  const recs = [];
  for (const c of cards) recs.push({ id: c.id, ...(await encryptJSON(key, c, c.id)) });
  const db = await openDB();
  const tx = db.transaction(['meta', 'cards'], 'readwrite');
  tx.objectStore('cards').clear();
  for (const r of recs) tx.objectStore('cards').put(r);
  tx.objectStore('meta').put({ k: 'vault', salt, iterations: PBKDF2_ITERATIONS, check, created: Date.now() });
  await txDone(tx);
  return { key, salt, iterations: PBKDF2_ITERATIONS };
}

// 回傳 { key, salt, iterations }；密碼錯誤時回傳 null
export async function unlock(password) {
  const v = await getMeta('vault');
  if (!v) throw new Error('還沒有建立保險箱');
  const key = await deriveKey(password, v.salt, v.iterations);
  try {
    const c = await decryptJSON(key, v.check, 'check');
    if (c.t !== CHECK_TEXT) return null;
  } catch {
    return null;
  }
  return { key, salt: v.salt, iterations: v.iterations };
}

export async function loadCards(key) {
  const db = await openDB();
  const recs = await reqP(db.transaction('cards').objectStore('cards').getAll());
  const out = [];
  for (const r of recs) out.push(await decryptJSON(key, r, r.id));
  return out;
}

export async function saveCard(key, card) {
  const rec = { id: card.id, ...(await encryptJSON(key, card, card.id)) };
  const db = await openDB();
  const tx = db.transaction('cards', 'readwrite');
  tx.objectStore('cards').put(rec);
  return txDone(tx);
}

export async function saveCards(key, cards) {
  const recs = [];
  for (const c of cards) recs.push({ id: c.id, ...(await encryptJSON(key, c, c.id)) });
  const db = await openDB();
  const tx = db.transaction('cards', 'readwrite');
  for (const r of recs) tx.objectStore('cards').put(r);
  return txDone(tx);
}

export async function deleteCard(id) {
  const db = await openDB();
  const tx = db.transaction('cards', 'readwrite');
  tx.objectStore('cards').delete(id);
  return txDone(tx);
}

// 換主密碼：用新密碼重新加密所有卡片，一次寫入
export async function changePassword(cards, newPassword) {
  return createVault(newPassword, cards);
}

export async function wipeAll() {
  const db = await openDB();
  const tx = db.transaction(['meta', 'cards'], 'readwrite');
  tx.objectStore('cards').clear();
  tx.objectStore('meta').clear();
  return txDone(tx);
}

// ---------- 加密備份檔 ----------

function b64(u8) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) s += String.fromCharCode(...u8.subarray(i, i + chunk));
  return btoa(s);
}

function unb64(str) {
  const s = atob(str);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}

// 備份用保險箱目前的金鑰（同一個主密碼）加密，檔案本身不含密碼
export async function makeBackup(vaultKeyInfo, cards) {
  const { key, salt, iterations } = vaultKeyInfo;
  const { iv, ct } = await encryptJSON(key, { cards, exported: Date.now() }, 'backup');
  return JSON.stringify({
    app: 'cardvault',
    v: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: b64(salt) },
    cipher: 'AES-GCM',
    iv: b64(iv),
    data: b64(ct),
  });
}

export function parseBackup(text) {
  let o;
  try { o = JSON.parse(text); } catch { throw new Error('這不是卡片備份檔'); }
  if (!o || o.app !== 'cardvault' || o.v !== 1) throw new Error('這不是卡片備份檔');
  return o;
}

// 回傳卡片陣列；密碼錯誤時回傳 null
export async function openBackup(backup, password) {
  const key = await deriveKey(password, unb64(backup.kdf.salt), backup.kdf.iterations);
  try {
    const o = await decryptJSON(key, { iv: unb64(backup.iv), ct: unb64(backup.data) }, 'backup');
    return Array.isArray(o.cards) ? o.cards : [];
  } catch {
    return null;
  }
}
