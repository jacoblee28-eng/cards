import * as V from './vault.js';

const APP_VERSION = '1.0.2';

// ---------- 狀態 ----------
let session = null;          // { key, salt, iterations }，鎖住時為 null
let cards = [];              // 解密後的卡片，只在解鎖時存在記憶體
let settings = { lockMin: 3, soonDays: 90, sort: 'name' };
let filter = { q: '', kind: 'all', autopay: false, soon: false, loc: '' };
let lastActivity = Date.now();
let hiddenAt = 0;
let busyOutside = false;     // 拍照、選檔、分享時暫停自動上鎖
let sheets = [];             // 疊在上面的頁面（詳細、編輯、設定）
let suppressPop = false;
const timers = new Set();

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

// ---------- 小工具 ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function later(fn, ms) {
  const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
  timers.add(t);
  return t;
}

let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3000);
}

const KIND_LABEL = { credit: '信用卡', debit: '金融卡' };
const NETWORKS = ['Visa', 'Mastercard', 'JCB', 'American Express', '銀聯', 'Diners Club', '其他'];

function detectNetwork(num) {
  const n = num.replace(/\D/g, '');
  if (/^4/.test(n)) return 'Visa';
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(n)) return 'Mastercard';
  if (/^3[47]/.test(n)) return 'American Express';
  if (/^35/.test(n)) return 'JCB';
  if (/^62/.test(n)) return '銀聯';
  if (/^3(0[0-5]|6|8|9)/.test(n)) return 'Diners Club';
  return '';
}

function luhnOk(num) {
  const n = num.replace(/\D/g, '');
  if (n.length < 12) return false;
  let sum = 0, alt = false;
  for (let i = n.length - 1; i >= 0; i--) {
    let d = +n[i];
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return sum % 10 === 0;
}

function groupNumber(num) {
  const n = num.replace(/\D/g, '');
  if (/^3[47]/.test(n) && n.length === 15) return `${n.slice(0, 4)} ${n.slice(4, 10)} ${n.slice(10)}`;
  return n.replace(/(.{4})/g, '$1 ').trim();
}

function last4(c) { return (c.number || '').slice(-4); }
function maskedNumber(c) { return c.number ? `•••• •••• •••• ${last4(c)}` : '（沒有填）'; }

function expText(c) {
  if (!c.exp) return '';
  const [y, m] = c.exp.split('-');
  return `${m}/${y.slice(2)}`;
}

function daysLeft(c) {
  if (!c.exp) return null;
  const [y, m] = c.exp.split('-').map(Number);
  const end = new Date(y, m, 0, 23, 59, 59);      // 該月最後一天
  return Math.floor((end - Date.now()) / 86400000);
}

function expStatus(c) {
  const d = daysLeft(c);
  if (d == null) return 'none';
  if (d < 0) return 'expired';
  if (d <= settings.soonDays) return 'soon';
  return 'ok';
}

function title(c) {
  return [c.bank, c.name].filter(Boolean).join(' ') || '未命名卡片';
}

function fmtTime(t) {
  if (!t) return '';
  const d = new Date(t);
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function netClass(c) {
  if (c.kind === 'debit' && !c.network) return 'n-debit';
  return {
    'Visa': 'n-visa', 'Mastercard': 'n-master', 'JCB': 'n-jcb', 'American Express': 'n-amex',
    '銀聯': 'n-union', 'Diners Club': 'n-diners',
  }[c.network] || 'n-other';
}

function thumb(c, cls = 'thumb') {
  if (c.photo) return h('img', { class: cls, src: c.photo, alt: '' });
  return h('div', { class: `${cls} ph ${netClass(c)}`, 'aria-hidden': 'true' },
    c.network || KIND_LABEL[c.kind] || '');
}

function allLocations() {
  return [...new Set(cards.map(c => (c.location || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
}
function allAutopay() {
  return [...new Set(cards.flatMap(c => c.autopay || []).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
}

async function markChanged() {
  const st = (await V.getMeta('state')) || {};
  await V.setMeta('state', { ...strip(st), lastChange: Date.now() });
}
function strip(o) { const { k, ...rest } = o; return rest; }

// ---------- 自動上鎖 ----------
function touch() { lastActivity = Date.now(); }
['pointerdown', 'keydown', 'scroll', 'input'].forEach(ev =>
  document.addEventListener(ev, touch, { passive: true, capture: true }));

setInterval(() => {
  if (session && !busyOutside && Date.now() - lastActivity > settings.lockMin * 60000) lock('閒置太久，已自動上鎖');
}, 10000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    if (session && !busyOutside) document.body.classList.add('privacy');
  } else {
    document.body.classList.remove('privacy');
    if (busyOutside) { busyOutside = false; touch(); return; }
    if (session && Date.now() - hiddenAt > 30000) lock('離開超過 30 秒，已自動上鎖');
    touch();
  }
});

// 執行會離開畫面的動作（拍照、選檔、分享）時不要上鎖
function awayFor(fn) {
  busyOutside = true;
  return fn();
}

function lock(msg) {
  session = null;
  cards = [];
  for (const t of timers) clearTimeout(t);
  timers.clear();
  closeAllSheets();
  renderLock(msg);
}

// ---------- 疊頁（手機返回鍵可關閉） ----------
const ICONS = {
  back: '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  lock: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  gear: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
};
function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = ICONS[name];   // 固定的內建圖示，不含任何使用者資料
  return t.content.firstChild;
}

function makeSheet(titleText, body, actions = []) {
  const h2 = h('h2', { text: titleText });
  const acts = h('div', { class: 'bar-actions' }, actions);
  const bodyEl = h('div', { class: 'sheet-body' }, body);
  const sheet = h('section', { class: 'sheet', role: 'dialog', 'aria-label': titleText },
    h('header', { class: 'bar' },
      h('button', { class: 'icon', 'aria-label': '返回', onclick: () => closeSheet() }, icon('back')),
      h2, acts),
    bodyEl);
  sheet._fill = (t, b, a) => {
    h2.textContent = t; sheet.setAttribute('aria-label', t);
    acts.replaceChildren(...(a || [])); bodyEl.replaceChildren(...[b].flat().filter(Boolean));
  };
  return sheet;
}

function openSheet(titleText, body, actions = []) {
  const sheet = makeSheet(titleText, body, actions);
  document.body.append(sheet);
  sheets.push(sheet);
  history.pushState({ sheet: sheets.length }, '');
  sheet.querySelector('.sheet-body').scrollTop = 0;
  return sheet;
}

function closeSheet() {
  if (sheets.length) history.back();
}

window.addEventListener('popstate', () => {
  if (suppressPop) { suppressPop = false; return; }
  const s = sheets.pop();
  if (s) s.remove();
});

function closeAllSheets() {
  const n = sheets.length;
  sheets.forEach(s => s.remove());
  sheets = [];
  document.querySelectorAll('.modal').forEach(m => m.remove());
  if (n) { suppressPop = true; history.go(-n); }
}

// 輸入密碼的小視窗，回傳字串或 null
function askPassword(titleText, hint = '') {
  return new Promise(resolve => {
    const inp = h('input', { type: 'password', autocomplete: 'off', class: 'full', 'aria-label': '密碼' });
    const done = v => { wrap.remove(); resolve(v); };
    const wrap = h('div', { class: 'modal' },
      h('div', { class: 'modal-box' },
        h('h3', { text: titleText }),
        hint && h('p', { class: 'muted', text: hint }),
        inp,
        h('div', { class: 'row-btns' },
          h('button', { onclick: () => done(null) }, '取消'),
          h('button', { class: 'primary', onclick: () => done(inp.value) }, '確定'))));
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') done(inp.value); });
    document.body.append(wrap);
    inp.focus();
  });
}

function pickFile(accept, capture) {
  return new Promise(resolve => {
    const inp = h('input', { type: 'file', accept: accept || false, capture: capture || false, class: 'hidden' });
    inp.addEventListener('change', () => { busyOutside = false; touch(); resolve(inp.files[0] || null); inp.remove(); });
    inp.addEventListener('cancel', () => { busyOutside = false; resolve(null); inp.remove(); });
    document.body.append(inp);
    awayFor(() => inp.click());
  });
}

// ---------- 首次設定 ----------
function renderSetup() {
  const p1 = h('input', { type: 'password', autocomplete: 'new-password', class: 'full', id: 'p1' });
  const p2 = h('input', { type: 'password', autocomplete: 'new-password', class: 'full', id: 'p2' });
  const err = h('p', { class: 'err', 'aria-live': 'polite' });
  const btn = h('button', { class: 'primary full' }, '建立');

  btn.onclick = async () => {
    err.textContent = '';
    if (p1.value.length < 8) { err.textContent = '主密碼至少要 8 個字'; return; }
    if (p1.value !== p2.value) { err.textContent = '兩次輸入的密碼不一樣'; return; }
    btn.disabled = true; btn.textContent = '建立中…';
    session = await V.createVault(p1.value);
    p1.value = p2.value = '';
    cards = [];
    navigator.storage?.persist?.();
    renderMain();
    toast('建立好了，按右下角 ＋ 新增第一張卡');
  };

  const restore = h('button', { class: 'link' }, '我有備份檔，從備份還原');
  restore.onclick = () => restoreFromBackup();

  app.replaceChildren(h('main', { class: 'center' },
    h('div', { class: 'logo', 'aria-hidden': 'true' }, '卡'),
    h('h1', { text: '我的卡片' }),
    h('p', { class: 'muted' }, '先設定一組主密碼。卡片資料會用它加密後只存在這支手機，不會上傳到任何地方。'),
    h('p', { class: 'warn' }, '忘記主密碼就沒辦法打開資料，也沒有人能幫你找回，請記在安全的地方。'),
    h('label', { for: 'p1', text: '主密碼（至少 8 個字，建議 12 字以上）' }), p1,
    h('label', { for: 'p2', text: '再輸入一次' }), p2,
    err, btn, restore));
  p1.focus();
}

async function restoreFromBackup() {
  const file = await pickFile();
  if (!file) return;
  let backup;
  try { backup = V.parseBackup(await file.text()); } catch (e) { toast(e.message); return; }
  const pw = await askPassword('輸入備份檔的主密碼', '還原後，這組密碼就是這支手機的主密碼。');
  if (!pw) return;
  toast('解密中…');
  const list = await V.openBackup(backup, pw);
  if (!list) { toast('密碼不對，打不開這個備份檔'); return; }
  session = await V.createVault(pw, list);
  cards = list;
  await V.setMeta('state', { lastBackup: Date.now(), lastChange: Date.now() });
  navigator.storage?.persist?.();
  renderMain();
  toast(`已還原 ${list.length} 張卡`);
}

// ---------- 上鎖畫面 ----------
function renderLock(msg) {
  const pw = h('input', { type: 'password', autocomplete: 'current-password', class: 'full', id: 'pw' });
  const err = h('p', { class: 'err', 'aria-live': 'polite', text: '' });
  const btn = h('button', { class: 'primary full' }, '解鎖');
  const go = async () => {
    if (!pw.value) return;
    btn.disabled = true; btn.textContent = '解鎖中…'; err.textContent = '';
    try {
      const s = await V.unlock(pw.value);
      if (!s) { err.textContent = '密碼不對'; btn.disabled = false; btn.textContent = '解鎖'; pw.select(); return; }
      session = s;
      pw.value = '';
      cards = await V.loadCards(s.key);
      touch();
      renderMain();
    } catch (e) {
      err.textContent = '打不開：' + e.message;
      btn.disabled = false; btn.textContent = '解鎖';
    }
  };
  btn.onclick = go;
  pw.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });

  const forgot = h('button', { class: 'link small' }, '忘記主密碼？');
  forgot.onclick = async () => {
    const ok = prompt('忘記主密碼就沒辦法解開資料。要刪除這支手機上的所有卡片、重新開始的話，請輸入「刪除」。');
    if (ok === '刪除') { await V.wipeAll(); renderSetup(); toast('已刪除，請重新設定'); }
  };

  app.replaceChildren(h('main', { class: 'center' },
    h('div', { class: 'logo', 'aria-hidden': 'true' }, '卡'),
    h('h1', { text: '我的卡片' }),
    msg && h('p', { class: 'muted', text: msg }),
    h('label', { for: 'pw', text: '主密碼' }), pw, err, btn, forgot));
  pw.focus();
}

// ---------- 主畫面（A 清單） ----------
function matches(c) {
  if (filter.kind !== 'all' && c.kind !== filter.kind) return false;
  if (filter.autopay && !(c.autopay && c.autopay.length)) return false;
  if (filter.soon && !['soon', 'expired'].includes(expStatus(c))) return false;
  if (filter.loc && (c.location || '').trim() !== filter.loc) return false;
  const q = filter.q.trim().toLowerCase();
  if (q) {
    const hay = [c.bank, c.name, c.network, KIND_LABEL[c.kind], last4(c), c.location, c.notes, ...(c.autopay || [])]
      .filter(Boolean).join(' ').toLowerCase();
    if (!q.split(/\s+/).every(w => hay.includes(w))) return false;
  }
  return true;
}

function sorted(list) {
  const by = settings.sort;
  return [...list].sort((a, b) => {
    if (by === 'exp') return (a.exp || '9999').localeCompare(b.exp || '9999');
    if (by === 'new') return (b.created || 0) - (a.created || 0);
    return title(a).localeCompare(title(b), 'zh-Hant');
  });
}

let listEl, chipsEl, locSel, bannerEl;

function renderMain() {
  const search = h('input', {
    type: 'search', class: 'search', placeholder: '搜尋銀行、末四碼、位置、扣繳', 'aria-label': '搜尋',
    autocomplete: 'off', value: filter.q,
  });
  search.addEventListener('input', () => { filter.q = search.value; refreshList(); });

  chipsEl = h('div', { class: 'chips', role: 'group', 'aria-label': '篩選' });
  locSel = h('select', { class: 'loc', 'aria-label': '位置' });
  locSel.addEventListener('change', () => { filter.loc = locSel.value; refreshList(); });
  const sortSel = h('select', { class: 'loc', 'aria-label': '排序' },
    h('option', { value: 'name' }, '依名稱'),
    h('option', { value: 'exp' }, '依到期日'),
    h('option', { value: 'new' }, '最近新增'));
  sortSel.value = settings.sort;
  sortSel.addEventListener('change', async () => { settings.sort = sortSel.value; await saveSettings(); refreshList(); });

  listEl = h('ul', { class: 'list' });
  bannerEl = h('div');

  app.replaceChildren(
    h('header', { class: 'top' },
      h('h1', { text: '我的卡片' }),
      h('button', { class: 'icon', 'aria-label': '設定', onclick: openSettings }, icon('gear')),
      h('button', { class: 'icon', 'aria-label': '上鎖', onclick: () => lock('已上鎖') }, icon('lock'))),
    h('div', { class: 'tools' }, bannerEl, search, chipsEl, h('div', { class: 'selects' }, locSel, sortSel)),
    listEl,
    h('button', { class: 'fab', 'aria-label': '新增卡片', onclick: () => openEdit(null) }, icon('plus')));
  refreshList();
  refreshBanner();
}

function chip(label, pressed, onclick) {
  return h('button', { class: 'chip' + (pressed ? ' on' : ''), 'aria-pressed': String(pressed), onclick }, label);
}

function refreshList() {
  if (!listEl) return;
  const nAuto = cards.filter(c => c.autopay && c.autopay.length).length;
  const nSoon = cards.filter(c => ['soon', 'expired'].includes(expStatus(c))).length;
  chipsEl.replaceChildren(
    chip(`全部 ${cards.length}`, filter.kind === 'all', () => { filter.kind = 'all'; refreshList(); }),
    chip('信用卡', filter.kind === 'credit', () => { filter.kind = 'credit'; refreshList(); }),
    chip('金融卡', filter.kind === 'debit', () => { filter.kind = 'debit'; refreshList(); }),
    chip(`有扣繳 ${nAuto}`, filter.autopay, () => { filter.autopay = !filter.autopay; refreshList(); }),
    chip(`快到期 ${nSoon}`, filter.soon, () => { filter.soon = !filter.soon; refreshList(); }));

  const locs = allLocations();
  if (filter.loc && !locs.includes(filter.loc)) filter.loc = '';
  locSel.replaceChildren(h('option', { value: '' }, '所有位置'), ...locs.map(l => h('option', { value: l }, l)));
  locSel.value = filter.loc;

  const shown = sorted(cards.filter(matches));
  if (!cards.length) {
    listEl.replaceChildren(h('li', { class: 'empty' }, '還沒有卡片，按右下角 ＋ 新增。'));
    return;
  }
  if (!shown.length) {
    listEl.replaceChildren(h('li', { class: 'empty' }, '沒有符合條件的卡片。'));
    return;
  }
  listEl.replaceChildren(...shown.map(c => {
    const st = expStatus(c);
    const metaBits = [c.number ? `•••• ${last4(c)}` : null, KIND_LABEL[c.kind], expText(c) ? `到期 ${expText(c)}` : null].filter(Boolean);
    const tags = [];
    if (st === 'expired') tags.push(h('span', { class: 'tag bad' }, '已過期'));
    else if (st === 'soon') tags.push(h('span', { class: 'tag warn' }, `${daysLeft(c)} 天後到期`));
    if (c.location) tags.push(h('span', { class: 'tag' }, c.location));
    for (const a of c.autopay || []) tags.push(h('span', { class: 'tag auto' }, `扣繳：${a}`));
    return h('li', {},
      h('button', { class: 'item', onclick: () => openDetail(c.id) },
        thumb(c),
        h('div', { class: 'item-main' },
          h('div', { class: 'item-title', text: title(c) }),
          h('div', { class: 'item-meta', text: metaBits.join(' · ') }),
          tags.length ? h('div', { class: 'tags' }, tags) : null)));
  }));
}

async function refreshBanner() {
  if (!bannerEl) return;
  const st = (await V.getMeta('state')) || {};
  const need = cards.length && (!st.lastBackup || (st.lastChange || 0) > st.lastBackup);
  if (!need) { bannerEl.replaceChildren(); return; }
  bannerEl.replaceChildren(h('div', { class: 'banner' },
    h('span', {}, st.lastBackup ? '有變更還沒備份' : '還沒有備份過'),
    h('button', { class: 'small', onclick: exportBackup }, '立即備份')));
}

// ---------- 卡片詳細 ----------
function openDetail(id) {
  const c = cards.find(x => x.id === id);
  if (!c) return;
  openSheet(title(c), detailBody(c), detailActions(c.id));
}

function detailActions(id) {
  return [h('button', { class: 'small', onclick: () => openEdit(cards.find(x => x.id === id)) }, '編輯')];
}

function revealRow(label, masked, real, copyLabel) {
  const val = h('span', { class: 'mono', text: masked });
  let shown = false, t = null;
  const btn = h('button', { class: 'small' }, '顯示');
  const hide = () => { shown = false; val.textContent = masked; btn.textContent = '顯示'; };
  btn.onclick = () => {
    if (shown) { hide(); clearTimeout(t); return; }
    shown = true; val.textContent = real; btn.textContent = '隱藏';
    clearTimeout(t); t = later(hide, 20000);
  };
  const copy = h('button', { class: 'small' }, '複製');
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(real.replace(/\s/g, ''));
      toast(`已複製${copyLabel}，30 秒後會清掉剪貼簿`);
      later(() => navigator.clipboard.writeText('').catch(() => {}), 30000);
    } catch { toast('沒辦法複製，請改用顯示'); }
  };
  return h('div', { class: 'field' },
    h('div', { class: 'f-label', text: label }),
    h('div', { class: 'f-row' }, val, h('span', { class: 'grow' }), btn, copy));
}

function info(label, value, cls) {
  if (!value) return null;
  return h('div', { class: 'field' }, h('div', { class: 'f-label', text: label }), h('div', { class: cls || '', text: value }));
}

function detailBody(c) {
  const st = expStatus(c);
  const d = daysLeft(c);
  let expLine = expText(c);
  if (st === 'expired') expLine += '（已過期）';
  else if (st === 'soon') expLine += `（${d} 天後到期）`;
  const del = h('button', { class: 'danger full' }, '刪除這張卡');
  del.onclick = async () => {
    if (!confirm(`確定刪除「${title(c)}」？刪除後沒辦法復原（除非有備份）。`)) return;
    await V.deleteCard(c.id);
    cards = cards.filter(x => x.id !== c.id);
    await markChanged();
    closeSheet();
    refreshList(); refreshBanner();
    toast('已刪除');
  };
  return [
    c.photo ? h('img', { class: 'face', src: c.photo, alt: `${title(c)} 卡面` }) : thumb(c, 'face'),
    info('類型', [KIND_LABEL[c.kind], c.network].filter(Boolean).join(' · ')),
    c.number ? revealRow('卡號', maskedNumber(c), groupNumber(c.number), '卡號') : info('卡號', '（沒有填）'),
    info('有效期限', expLine, st === 'expired' ? 'bad' : st === 'soon' ? 'warnt' : ''),
    c.cvv ? revealRow('安全碼', '•'.repeat(c.cvv.length), c.cvv, '安全碼') : null,
    info('放在哪裡', c.location),
    c.autopay && c.autopay.length
      ? h('div', { class: 'field' }, h('div', { class: 'f-label', text: '自動扣繳' }),
          h('div', { class: 'tags' }, c.autopay.map(a => h('span', { class: 'tag auto', text: a }))))
      : null,
    info('用途與備註', c.notes, 'pre'),
    h('p', { class: 'muted small', text: `新增 ${fmtTime(c.created)}　更新 ${fmtTime(c.updated)}` }),
    del,
  ];
}

// ---------- 新增 / 編輯 ----------
function openEdit(orig) {
  const c = orig ? structuredClone(orig) : {
    id: V.newId(), kind: 'credit', bank: '', name: '', network: '', number: '', exp: '', cvv: '',
    location: '', autopay: [], notes: '', photo: null,
  };
  const uid = 'f' + Math.random().toString(36).slice(2, 7);   // 避免瀏覽器自動填入或記住卡號

  const kindBox = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '類型' });
  const drawKind = () => kindBox.replaceChildren(...Object.entries(KIND_LABEL).map(([k, l]) =>
    h('button', { type: 'button', role: 'radio', 'aria-checked': String(c.kind === k), class: c.kind === k ? 'on' : '',
      onclick: () => { c.kind = k; drawKind(); } }, l)));
  drawKind();

  const bank = h('input', { id: uid + 'b', class: 'full', autocomplete: 'off', value: c.bank, placeholder: '例如：A 銀行' });
  const name = h('input', { id: uid + 'n', class: 'full', autocomplete: 'off', value: c.name, placeholder: '例如：回饋卡' });

  const num = h('input', { id: uid + 'x', class: 'full mono', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false',
    value: groupNumber(c.number || ''), placeholder: '自己輸入卡號' });
  const numHint = h('div', { class: 'hint', 'aria-live': 'polite' });
  const net = h('select', { id: uid + 'w', class: 'full' },
    h('option', { value: '' }, '自動判斷'), ...NETWORKS.map(n => h('option', { value: n }, n)));
  net.value = NETWORKS.includes(c.network) ? c.network : '';
  const updNum = () => {
    const d = num.value.replace(/\D/g, '').slice(0, 19);
    num.value = groupNumber(d);
    const det = detectNetwork(d);
    let msg = '';
    if (d.length >= 12) msg = luhnOk(d) ? '' : '卡號檢查碼不對，請再看一次';
    if (det && !net.value) msg = `看起來是 ${det}` + (msg ? `。${msg}` : '');
    numHint.textContent = msg;
  };
  num.addEventListener('input', updNum);
  updNum();

  const now = new Date();
  const [ey, em] = (c.exp || '').split('-');
  const mon = h('select', { id: uid + 'm', 'aria-label': '到期月份' },
    h('option', { value: '' }, '月'), ...Array.from({ length: 12 }, (_, i) => {
      const v = String(i + 1).padStart(2, '0'); return h('option', { value: v }, v);
    }));
  const years = new Set(Array.from({ length: 16 }, (_, i) => now.getFullYear() - 3 + i));
  if (ey) years.add(+ey);
  const yr = h('select', { id: uid + 'y', 'aria-label': '到期年份' },
    h('option', { value: '' }, '年'), ...[...years].sort().map(y => h('option', { value: String(y) }, String(y))));
  mon.value = em || ''; yr.value = ey || '';

  const cvv = h('input', { id: uid + 'c', class: 'mono secret', inputmode: 'numeric', autocomplete: 'off', maxlength: '4',
    value: c.cvv || '', placeholder: '3 或 4 碼（可不填）', spellcheck: 'false' });
  const cvvBtn = h('button', { type: 'button', class: 'small' }, '顯示');
  cvvBtn.onclick = () => {
    const s = cvv.classList.toggle('secret');
    cvvBtn.textContent = s ? '顯示' : '隱藏';
  };
  cvv.addEventListener('input', () => { cvv.value = cvv.value.replace(/\D/g, '').slice(0, 4); });

  const locList = h('datalist', { id: uid + 'll' }, allLocations().map(l => h('option', { value: l })));
  const loc = h('input', { id: uid + 'l', class: 'full', autocomplete: 'off', list: uid + 'll', value: c.location || '', placeholder: '例如：皮包、書房抽屜' });
  const locQuick = h('div', { class: 'tags' }, allLocations().map(l =>
    h('button', { type: 'button', class: 'tag btn', onclick: () => { loc.value = l; } }, l)));

  const apChips = h('div', { class: 'tags' });
  const drawAp = () => apChips.replaceChildren(...c.autopay.map((a, i) =>
    h('span', { class: 'tag auto' }, a,
      h('button', { type: 'button', class: 'x', 'aria-label': `移除 ${a}`, onclick: () => { c.autopay.splice(i, 1); drawAp(); } }, '×'))));
  drawAp();
  const apList = h('datalist', { id: uid + 'al' }, allAutopay().map(a => h('option', { value: a })));
  const apIn = h('input', { id: uid + 'a', autocomplete: 'off', list: uid + 'al', placeholder: '例如：健身房、電信費' });
  const addAp = () => {
    const v = apIn.value.trim();
    if (v && !c.autopay.includes(v)) c.autopay.push(v);
    apIn.value = ''; drawAp();
  };
  apIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addAp(); } });

  const notes = h('textarea', { id: uid + 't', class: 'full', rows: '3', placeholder: '例如：網購用、國外刷卡 3% 回饋' });
  notes.value = c.notes || '';

  const photoBox = h('div', { class: 'photo-box' });
  const drawPhoto = () => photoBox.replaceChildren(
    c.photo ? h('img', { class: 'face', src: c.photo, alt: '卡面預覽' }) : h('div', { class: 'muted small' }, '還沒有卡面照片'),
    h('div', { class: 'row-btns' },
      h('button', { type: 'button', onclick: () => takePhoto('environment') }, '拍照'),
      h('button', { type: 'button', onclick: () => takePhoto() }, '選照片'),
      c.photo && h('button', { type: 'button', onclick: () => { c.photo = null; drawPhoto(); } }, '移除照片')));
  async function takePhoto(capture) {
    const f = await pickFile('image/*', capture);
    if (!f) return;
    try { c.photo = await shrinkImage(f); drawPhoto(); }
    catch { toast('讀不到這張照片'); }
  }
  drawPhoto();

  const err = h('p', { class: 'err', 'aria-live': 'polite' });
  const save = h('button', { class: 'primary full' }, '儲存');
  save.onclick = async () => {
    err.textContent = '';
    addAp();
    const digits = num.value.replace(/\D/g, '');
    c.bank = bank.value.trim();
    c.name = name.value.trim();
    c.number = digits;
    c.network = net.value || detectNetwork(digits) || (c.kind === 'debit' ? '' : c.network || '');
    c.exp = mon.value && yr.value ? `${yr.value}-${mon.value}` : '';
    c.cvv = cvv.value;
    c.location = loc.value.trim();
    c.notes = notes.value.trim();
    if (!c.bank && !c.name) { err.textContent = '請至少填發卡銀行或卡片名稱'; return; }
    if (digits && (digits.length < 12 || digits.length > 19)) { err.textContent = '卡號長度不對（應該是 12 到 19 碼）'; return; }
    if ((mon.value && !yr.value) || (!mon.value && yr.value)) { err.textContent = '有效期限的月和年要一起選'; return; }
    if (c.cvv && c.cvv.length < 3) { err.textContent = '安全碼應該是 3 或 4 碼'; return; }
    const t = Date.now();
    c.created = c.created || t;
    c.updated = t;
    save.disabled = true;
    try {
      await V.saveCard(session.key, c);
    } catch (e) {
      save.disabled = false;
      err.textContent = '存不進去：' + e.message;
      return;
    }
    const i = cards.findIndex(x => x.id === c.id);
    if (i >= 0) cards[i] = c; else cards.push(c);
    await markChanged();
    refreshList(); refreshBanner();
    const below = sheets[sheets.length - 2];
    closeSheet();
    if (orig && below) below._fill(title(c), detailBody(c), detailActions(c.id));
    toast('已儲存');
  };

  const L = (id, text) => h('label', { for: id, text });
  openSheet(orig ? '編輯卡片' : '新增卡片', [
    h('div', { class: 'field' }, h('div', { class: 'f-label', text: '類型' }), kindBox),
    L(uid + 'b', '發卡銀行'), bank,
    L(uid + 'n', '卡片名稱'), name,
    L(uid + 'x', '卡號'), num, numHint,
    L(uid + 'w', '卡別'), net,
    h('div', { class: 'f-label' }, '有效期限'), h('div', { class: 'f-row' }, mon, h('span', {}, ' / '), yr),
    L(uid + 'c', '安全碼'), h('div', { class: 'f-row' }, cvv, cvvBtn),
    h('div', { class: 'f-label' }, '卡面照片'), photoBox,
    L(uid + 'l', '放在哪裡'), loc, locList, locQuick,
    L(uid + 'a', '自動扣繳項目'), h('div', { class: 'f-row' }, apIn, h('button', { type: 'button', class: 'small', onclick: addAp }, '加入')), apList, apChips,
    L(uid + 't', '用途與備註'), notes,
    err, save,
  ]);
}

async function shrinkImage(file, maxW = 1000) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch {
    const url = URL.createObjectURL(file);
    bmp = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
    URL.revokeObjectURL(url);
  }
  const w0 = bmp.width, h0 = bmp.height;
  const scale = Math.min(1, maxW / Math.max(w0, h0));
  const cv = document.createElement('canvas');
  cv.width = Math.round(w0 * scale); cv.height = Math.round(h0 * scale);
  cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', 0.8);
}

// ---------- 設定與備份 ----------
async function saveSettings() { await V.setMeta('settings', settings); }

function backupName() {
  const d = new Date(); const p = x => String(x).padStart(2, '0');
  return `卡片備份-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.json`;
}

async function exportBackup() {
  const text = await V.makeBackup(session, cards);
  const file = new File([text], backupName(), { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await awayFor(() => navigator.share({ files: [file], title: '卡片加密備份' }));
      busyOutside = false;
      await afterBackup();
      return;
    } catch (e) {
      busyOutside = false;
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = h('a', { href: url, download: file.name, class: 'hidden' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  await afterBackup();
}

async function afterBackup() {
  const st = (await V.getMeta('state')) || {};
  await V.setMeta('state', { ...strip(st), lastBackup: Date.now() });
  refreshBanner();
  toast('備份檔已產生，請存到 Drive 或 OneDrive');
}

async function importBackup() {
  const file = await pickFile();
  if (!file) return;
  let backup;
  try { backup = V.parseBackup(await file.text()); } catch (e) { toast(e.message); return; }
  const pw = await askPassword('輸入這個備份檔的主密碼');
  if (!pw) return;
  toast('解密中…');
  const list = await V.openBackup(backup, pw);
  if (!list) { toast('密碼不對，打不開這個備份檔'); return; }
  const changed = [];
  let added = 0, updated = 0;
  for (const b of list) {
    const cur = cards.find(x => x.id === b.id);
    if (!cur) { added++; changed.push(b); }
    else if ((b.updated || 0) > (cur.updated || 0)) { updated++; changed.push(b); }
  }
  if (!changed.length) { toast('備份裡的卡片這裡都有了，沒有變更'); return; }
  if (!confirm(`備份裡有 ${added} 張新卡、${updated} 張比較新的資料。要匯入嗎？`)) return;
  await V.saveCards(session.key, changed);
  for (const b of changed) {
    const i = cards.findIndex(x => x.id === b.id);
    if (i >= 0) cards[i] = b; else cards.push(b);
  }
  await markChanged();
  refreshList(); refreshBanner();
  toast(`已匯入 ${changed.length} 張`);
}

async function changeMaster() {
  const cur = await askPassword('輸入目前的主密碼');
  if (cur == null) return;
  if (!(await V.unlock(cur))) { toast('目前的主密碼不對'); return; }
  const n1 = await askPassword('輸入新的主密碼', '至少 8 個字。舊的備份檔還是要用舊密碼打開。');
  if (n1 == null) return;
  if (n1.length < 8) { toast('主密碼至少要 8 個字'); return; }
  const n2 = await askPassword('再輸入一次新的主密碼');
  if (n1 !== n2) { toast('兩次輸入的密碼不一樣，沒有更改'); return; }
  session = await V.changePassword(cards, n1);
  await markChanged();
  refreshBanner();
  toast('主密碼已更改，建議馬上重新備份');
}

async function openSettings() {
  const st = (await V.getMeta('state')) || {};
  const lockSel = h('select', { id: 'lockmin' }, [1, 3, 5, 10].map(m => h('option', { value: String(m) }, `${m} 分鐘`)));
  lockSel.value = String(settings.lockMin);
  lockSel.onchange = async () => { settings.lockMin = +lockSel.value; await saveSettings(); };
  const soonSel = h('select', { id: 'soondays' }, [30, 60, 90, 180].map(d => h('option', { value: String(d) }, `${d} 天內`)));
  soonSel.value = String(settings.soonDays);
  soonSel.onchange = async () => { settings.soonDays = +soonSel.value; await saveSettings(); refreshList(); };

  const wipe = h('button', { class: 'danger full' }, '刪除這支手機上的所有資料');
  wipe.onclick = async () => {
    const ok = prompt('會刪除所有卡片和主密碼，沒辦法復原。確定的話請輸入「刪除」。');
    if (ok !== '刪除') return;
    await V.wipeAll();
    session = null; cards = [];
    closeAllSheets();
    renderSetup();
    toast('已全部刪除');
  };

  openSheet('設定', [
    h('h3', { text: '備份' }),
    h('p', { class: 'muted small' }, '備份檔一樣用主密碼加密。產生後請存到 Google Drive 或 OneDrive；換手機或在電腦上看時，用「從備份還原」打開。'),
    h('p', { class: 'small', text: `上次備份：${st.lastBackup ? fmtTime(st.lastBackup) : '還沒有'}` }),
    h('div', { class: 'row-btns' },
      h('button', { class: 'primary', onclick: exportBackup }, '產生加密備份'),
      h('button', { onclick: importBackup }, '匯入備份')),
    h('h3', { text: '安全' }),
    h('div', { class: 'f-row' }, h('label', { for: 'lockmin', text: '閒置多久自動上鎖' }), h('span', { class: 'grow' }), lockSel),
    h('p', { class: 'muted small' }, '切到別的 App 超過 30 秒也會上鎖。'),
    h('button', { class: 'full', onclick: changeMaster }, '更改主密碼'),
    h('h3', { text: '顯示' }),
    h('div', { class: 'f-row' }, h('label', { for: 'soondays', text: '「快到期」是指' }), h('span', { class: 'grow' }), soonSel),
    h('h3', { text: '刪除' }),
    wipe,
    h('p', { class: 'muted small' }, `版本 ${APP_VERSION}。資料只存在這支手機的瀏覽器裡，清除 Chrome 的網站資料或解除安裝 App 會一起刪掉，請定期備份。`),
  ]);
}

// ---------- 啟動 ----------
async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (!window.crypto?.subtle || !window.indexedDB) {
    app.replaceChildren(h('main', { class: 'center' }, h('p', { class: 'err' }, '這個瀏覽器不支援加密功能，請用 Chrome 開啟（網址要是 https）。')));
    return;
  }
  const s = await V.getMeta('settings');
  if (s) settings = { ...settings, ...strip(s) };
  if (await V.hasVault()) renderLock();
  else renderSetup();
}

start();
