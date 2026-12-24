// Personal Hub mobile PWA. All data is decrypted in memory only; IndexedDB holds the encrypted cache,
// the pairing config (repo + token) and a few non-sensitive flags. Nothing is ever sent anywhere but GitHub, as ciphertext.
import {activity,scanTicket} from './ticket.mjs';
import { encryptVault, decryptVault, VaultError, toB64 } from './crypto.mjs';
import { createMusic } from './music.mjs';
import * as bio from './biometric.mjs';
import { parseTapLines, buildPayload, enqueue, captureNow, MAX_BATCH, createLocationQueue, tapStatusText } from './location.mjs';
import {scanReceipt} from './receipt-camera.mjs';
import { SECTIONS, emptyPayload, mergePayloads, createGitHubClient, syncVault, sendToInbox, upsert, remove, live, uuid } from './sync.mjs';

const $ = s => document.querySelector(s);
const app = $('#app'), sheet = $('#sheet');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => USD.format((cents || 0) / 100);
const STATUSES = ['queued', 'applied', 'oa', 'interview', 'offer', 'rejected', 'withdrawn'];
const LABEL = { queued: 'Queued', applied: 'Applied', oa: 'OA', interview: 'Interview', offer: 'Offer', rejected: 'Rejected', withdrawn: 'Withdrawn' };
const ICON = {
  overview: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/></svg>',
  finance: '<svg viewBox="0 0 24 24"><path d="M3 17l5-6 4 3 8-9"/><path d="M15 5h5v5"/><path d="M3 21h18"/></svg>',
  career: '<svg viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/><path d="M3 13h18"/></svg>',
  music: '<svg viewBox="0 0 24 24"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  sync: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-14-4L4 9"/><path d="M4 4v5h5"/><path d="M4 13a8 8 0 0 0 14 4l2-2"/><path d="M20 20v-5h-5"/></svg>'
};

const LOGO = '<svg class="mark" viewBox="0 0 64 64" width="32" height="32" aria-hidden="true" focusable="false"><defs><linearGradient id="lg" x2="1" y2="1"><stop stop-color="#38bdf8"/><stop offset="1" stop-color="#818cf8"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="#0b1320"/><g fill="none" stroke="url(#lg)" stroke-width="3" stroke-linejoin="round"><path d="m32 18 12 7v14l-12 7-12-7V25zM32 18V9m12 16 9-5m-9 19 9 5M32 46v9m-12-16-9 5m9-19-9-5"/></g><g fill="#38bdf8"><circle cx="32" cy="9" r="3"/><circle cx="32" cy="55" r="3"/><circle cx="53" cy="20" r="3"/><circle cx="53" cy="44" r="3"/><circle cx="11" cy="20" r="3"/><circle cx="11" cy="44" r="3"/><path d="m32 24 7 4v8l-7 4-7-4v-8z"/></g></svg>';
const CAMERA = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l1.6-2.4h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.2" r="3.4"/></svg>';
const sw = (on, act, label) => `<button class="switch" type="button" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${label}" data-act="${act}"><i></i></button>`;

// ───────────── IndexedDB key/value ─────────────
const dbp = new Promise((resolve, reject) => {
  if (!('indexedDB' in window)) return reject(new Error('IndexedDB is unavailable (private browsing?)'));
  const r = indexedDB.open('hub-mobile', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
});
const kvTx = (mode, fn) => dbp.then(db => new Promise((resolve, reject) => {
  const t = db.transaction('kv', mode), req = fn(t.objectStore('kv'));
  t.oncomplete = () => resolve(req.result); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
}));
const kv = { get: k => kvTx('readonly', s => s.get(k)), set: (k, v) => kvTx('readwrite', s => s.put(v, k)), del: k => kvTx('readwrite', s => s.delete(k)), clear: () => kvTx('readwrite', s => s.clear()) };

// ───────────── state ─────────────
const S = { cfg: null, pass: null, P: null, tab: 'overview', filter: 'all', q: '', syncing: false, version: 0, error: '', pairing: null,
  meta: { lastSyncAt: null, lastOk: null, dirty: false, log: [], lastAccount: null } };

function ensureShape(P) {
  P ??= emptyPayload(S.cfg?.deviceId);
  for (const [section, kinds] of Object.entries(SECTIONS)) { P[section] ??= {}; for (const k of kinds) P[section][k] ??= []; }
  return P;
}
const toast = message => { const el = $('#toast'); el.textContent = message; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 2600); };
const pad = n => String(n).padStart(2, '0');
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const ago = iso => { if (!iso) return 'never'; const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
const parseCents = text => { const n = Number(String(text).replace(/[$,\s]/g, '')); return Number.isFinite(n) && n > 0 && n < 1e9 ? Math.round(n * 100) : null; };

// ───────────── derived finance numbers ─────────────
function finance() {
  const { accounts: a, transactions: t, budgets: b, loans: l } = S.P.finance;
  const accounts = live(a), txs = live(t), month = todayStr().slice(0, 7), sums = new Map();
  for (const x of txs) sums.set(x.accountId, (sums.get(x.accountId) || 0) + x.amountCents);
  const balance = acc => (acc.baseCents || 0) + (sums.get(acc.id) || 0);
  const open = accounts.filter(x => !x.archived);
  const netWorth = open.reduce((s, x) => s + balance(x), 0);
  const loanDebt = Math.round(live(l).reduce((s, x) => s + (Number(x.balance) || 0), 0) * 100);
  const debt = open.filter(x => x.type === 'credit').reduce((s, x) => s + Math.max(0, -balance(x)), 0) + loanDebt;
  const inMonth = txs.filter(x => String(x.date).startsWith(month));
  const spend = -inMonth.filter(x => x.amountCents < 0).reduce((s, x) => s + x.amountCents, 0);
  const income = inMonth.filter(x => x.amountCents > 0).reduce((s, x) => s + x.amountCents, 0);
  const rate = income > 0 ? (income - spend) / income : null;
  const names = new Map(accounts.map(x => [x.id, x.name]));
  const recent = [...txs,...activity(txs,S.P.finance.receiptActivity,localTickets)].sort((x, y) => (y.date > x.date ? 1 : y.date < x.date ? -1 : String(y.createdAt).localeCompare(String(x.createdAt))));
  const pendingList = recent.filter(x => x.estimate), pending = pendingList.filter(x => x.amountCents != null && String(x.date).startsWith(month)).reduce((s, x) => s + Math.abs(x.amountCents), 0);
  const spentBy = new Map();
  for (const x of inMonth) if (x.amountCents < 0) spentBy.set(String(x.category || '').toLowerCase(), (spentBy.get(String(x.category || '').toLowerCase()) || 0) - x.amountCents);
  const budgets = live(b).filter(x => x.month === month).map(x => ({ ...x, spent: spentBy.get(String(x.category).toLowerCase()) || 0 }));
  const categories = [...new Set([...live(S.P.finance.rules).map(r => r.category), ...txs.map(x => x.category)].filter(Boolean))].sort();
  return { accounts, open, balance, netWorth, debt, spend, income, rate, names, recent, budgets, categories, month, count:txs.length, pending, pendingCount: pendingList.length };
}
const pct = r => (r == null ? '—' : `${(r * 100).toFixed(0)}%`);

// ───────────── persistence ─────────────
let persistLoop = null, again = false;
function persist() {
  if(!S.pass||!S.P)return persistLoop;
  again = true;
  persistLoop ??= (async () => {
    try {
      while (again) {
        again = false;
        if (!S.pass || !S.P) break;
        await kv.set('cache', await encryptVault(S.P, S.pass, { deviceId: S.cfg.deviceId }));
        await kv.set('meta', S.meta);
      }
    } catch (error) { toast(`Could not save on this phone: ${error.message}`); }
    finally { persistLoop = null; }
  })();
  return persistLoop;
}
const logLine = (ok, message) => { S.meta.log = [{ at: new Date().toISOString(), ok, message }, ...S.meta.log].slice(0, 50); };
let syncTimer = 0, verifiedSha=null;
function commit() {
  verifiedSha=null; S.version++; S.meta.dirty = true; render(); persist();
  clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), 2500);
}

// ───────────── sync ─────────────
async function sync({ manual = false } = {}) {
  void flushBox();
  if (S.syncing || !S.cfg || !S.pass || !S.P) return;
  if (!S.cfg.token) { S.meta.lastOk=false;render();if (manual) toast('No token on this phone. Pair again.'); return; }
  if (!navigator.onLine) { if (manual) toast('Offline. Your edits are saved and will sync later.'); render(); return; }
  S.syncing = true; render();
  let unchanged=false;
  const startVersion = S.version, cfg=S.cfg, session=S.meta;
  const current=()=>S.cfg===cfg && S.meta===session && !!S.pass && !!S.P;
  const receive=payload=>{
    if(!current())return;
    S.P=ensureShape(mergePayloads(S.P,payload,{deviceId:cfg.deviceId}).payload);
  };
  try {
    const client = createGitHubClient({ repo: S.cfg.repo, token: S.cfg.token });
    const r = await syncVault({ local: structuredClone(S.P), passphrase: S.pass, client, deviceId: cfg.deviceId, allowCreate: false,
      knownSha:manual||S.meta.dirty?null:verifiedSha,
      onPull:payload=>{if(current()){verifiedSha=null;receive(payload);persist()}} });
    if(!current())return;
    if(!r.unchanged)receive(r.payload);
    S.meta.dirty = S.version !== startVersion;
    verifiedSha=S.meta.dirty?null:r.sha;
    S.meta.lastSyncAt = new Date().toISOString(); S.meta.lastOk = true;
    if(r.unchanged){unchanged=true;return;}
    const total=live(r.payload.finance.transactions).length;
    logLine(true, (r.pushed ? `Synced: pulled ${r.pulled}, pushed ${r.pushedCount}` : r.pulled ? `Pulled ${r.pulled} change(s)` : 'Already up to date')+' · '+total+' transactions in vault');
    for (const c of r.conflicts.slice(0, 8)) logLine(true, `Conflict on ${c.kind} ${String(c.id).slice(0, 8)}: kept the newest edit (${c.winner})`);
    for (const n of r.notes) logLine(true, n);
    if (manual) toast('Synced · '+total+' transactions in vault');
    if (S.meta.dirty) { clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), 1500); }
  } catch (error) {
    if(!current())return;
    S.meta.lastOk = false; logLine(false, error.message || 'Sync failed');
    if(error.code==='network'||error.code==='conflict'){
      clearTimeout(syncTimer);
      syncTimer=setTimeout(()=>{if(current()&&document.visibilityState==='visible')sync()},30000);
    }
    if (manual || error.code !== 'network') toast(error.message || 'Sync failed');
  } finally { S.syncing = false; render(); if(current()&&!unchanged)persist(); }
}
window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { sync(); locOpen(); } });
setInterval(() => {
  if(document.visibilityState!=='visible'||!S.pass)return;
  const elapsed=Date.now()-(Date.parse(S.meta.lastSyncAt)||0);
  if(S.meta.dirty||elapsed>=(S.tab==='finance'?55000:295000))sync();
  else if(queuedCount) void flushBox();
},60000);

// ───────────── pairing / unlock ─────────────
const b64urlToText = s => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)); return new TextDecoder().decode(Uint8Array.from(b, c => c.charCodeAt(0))); };
function parsePairing(input) {
  const text = String(input || '').trim(); if (!text) return null;
  const fromLink = /#pair=([A-Za-z0-9_-]+)/.exec(text)?.[1];
  const candidates = fromLink ? [fromLink] : [text, text.replace(/^pair=/, '')];
  for (const c of candidates) {
    for (const attempt of [() => JSON.parse(c), () => JSON.parse(b64urlToText(c))]) {
      try { const o = attempt(); if (o && /^[\w.-]+\/[\w.-]+$/.test(o.repo || '') && typeof o.token === 'string' && o.token) return { repo: o.repo, token: o.token, mobileUrl: o.mobileUrl || '', pass: typeof o.pass === 'string' ? o.pass : '' }; } catch { /* try next */ }
    }
  }
  return null;
}

async function connect(form) {
  S.draft = form.code.value; const pairing = parsePairing(form.code.value) || S.pairing, pass = form.pass.value || pairing?.pass || '';
  return connectWith(pairing, pass);
}
async function connectWith(pairing, pass) {
  verifiedSha=null;txQuery='';txLimit=40;
  if (pairing) { const { pass: _p, ...rest } = pairing; pairing = rest; }
  if (!pairing) return fail('That setup code is not valid. Copy it again from Personal Hub → Settings.');
  if (pass.length < 8) return fail('Enter the vault passphrase (at least 8 characters).');
  S.cfg = { ...pairing, deviceId: `ios-${uuid().slice(0, 8)}` }; S.pass = pass; S.P = ensureShape(null);
  busy('Pulling your encrypted vault…');
  try {
    const r = await syncVault({ local: S.P, passphrase: pass, client: createGitHubClient({ repo: S.cfg.repo, token: S.cfg.token }), deviceId: S.cfg.deviceId, allowCreate: false });
    S.P = ensureShape(r.payload);
    S.meta = { lastSyncAt: new Date().toISOString(), lastOk: true, dirty: false, log: [], lastAccount: null }; logLine(true, 'Paired and pulled vault');
    await kv.set('cfg', S.cfg); await persist(); S.pairing = null; S.draft = ''; render();
  } catch (error) { S.cfg = null; S.pass = null; S.P = null; fail(error.message); }
}
async function unlock(form) { return unlockWith(form.pass.value); }
async function unlockWith(pass, viaBio = false) {
  busy('Unlocking…');
  try {
    const cache = await kv.get('cache');
    if (cache) S.P = ensureShape(await decryptVault(cache, pass));
    else {
      const r = await syncVault({ local: ensureShape(null), passphrase: pass, client: createGitHubClient({ repo: S.cfg.repo, token: S.cfg.token }), deviceId: S.cfg.deviceId, allowCreate: false });
      S.P = ensureShape(r.payload);
    }
    S.pass = pass; await readBox(S.cfg).catch(()=>toast('Outbox unavailable. Try again from Sync.')); render(); sync(); locOpen();
  } catch (error) {
    S.P = null;
    if (viaBio) S.showPass = true;
    if (viaBio && error instanceof VaultError) { await kv.del('bio'); S.bio = null; return fail('The saved Face ID passphrase no longer matches the vault. Type the passphrase, then turn Face ID on again.'); }
    fail(error instanceof VaultError ? 'Wrong passphrase.' : error.message);
  }
}
async function unlockBio() {
  if (!S.bio) return;
  try { var pass = await bio.unlockWith(S.bio); }
  catch (error) { if (error?.name === 'NotAllowedError') return; S.error = error.message || 'Face ID failed. Type the passphrase.'; S.showPass = true; return render(); }
  unlockWith(pass, true);
}
async function enableBio() {
  if (!S.pass) return toast('Unlock first.');
  try { S.bio = await bio.enroll(S.pass); await kv.set('bio', S.bio); toast('Face ID unlock is on.'); render(); }
  catch (error) { if (error?.name !== 'NotAllowedError') toast(error.message || 'Could not turn on Face ID.'); }
}
async function disableBio() { await kv.del('bio'); S.bio = null; toast('Face ID unlock is off.'); render(); }
const busy = message => { S.error = ''; app.innerHTML = `<div class="gate"><p class="boot cy">${esc(message)}</p></div>`; };
const fail = message => { S.error = message; render(); };

// ───────────── rendering ─────────────
function gate() {
  const setup = !S.cfg, hasBio = !setup && !!S.bio, pass = setup || !hasBio || !!S.showPass;
  app.innerHTML = `<div class="gate">${LOGO}<h1>PERSONAL HUB</h1>
    <p class="muted lead">${setup ? 'Pair this phone with your encrypted vault. Your data is decrypted only on this device.' : 'Your vault is locked.'}</p>
    <form class="form" id="gateForm" autocomplete="off">
      ${setup ? '<button class="btn primary" type="button" data-act="scan">Scan QR code</button><p class="muted small">Open Personal Hub on your PC \u2192 Settings \u2192 Phone, then point the camera at the QR code.</p>' : ''}
      ${setup ? `<details class="paste"><summary>Or paste a setup code</summary><label>Setup code or link<textarea name="code" rows="3" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="Paste the code copied from Personal Hub \u2192 Settings \u2192 Phone Sync">${esc(S.draft || '')}</textarea></label></details>${S.pairing ? `<p class="up">\u2713 Setup found for <span class="mono">${esc(S.pairing.repo)}</span></p>` : ''}` : ''}
      ${hasBio && !pass ? '<button class="btn primary" type="button" data-act="unlockBio">Unlock with Face ID</button><button class="linkbtn" type="button" data-act="showPass">Use passphrase instead</button>' : ''}
      ${hasBio && !pass ? `<p class="err" role="alert">${esc(S.error)}</p>` : ''}
      <div class="passblock" ${pass ? '' : 'hidden'}>
        <label>Vault passphrase<input name="pass" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" ${pass && (S.pairing || !hasBio || S.showPass) ? 'autofocus' : ''} ${pass ? 'required' : ''}></label>
        ${pass ? `<p class="err" role="alert">${esc(S.error)}</p>` : ''}
        <button class="btn primary" type="submit">${setup ? 'Pair &amp; unlock' : 'Unlock'}</button>
        ${hasBio ? '<button class="linkbtn" type="button" data-act="hidePass">Use Face ID instead</button>' : ''}
      </div>
    </form>
    ${setup ? '' : '<button class="linkbtn forget" type="button" data-act="forget">Forget this phone</button>'}</div>`;
  const form = $('#gateForm');
  form.addEventListener('submit', e => { e.preventDefault(); (setup ? connect : unlock)(form); });
}

function pill() {
  if (S.syncing) return '<button class="sync-pill busy" data-act="sync">Syncing…</button>';
  if (!navigator.onLine) return `<button class="sync-pill bad" data-act="sync">Offline${S.meta.dirty ? ' · pending' : ''}</button>`;
  if (S.meta.lastOk === false) return '<button class="sync-pill bad" data-act="sync">Sync failed</button>';
  if (S.meta.dirty) return '<button class="sync-pill bad" data-act="sync">Pending</button>';
  return S.meta.lastSyncAt ? `<button class="sync-pill ok" data-act="sync">Synced ${esc(ago(S.meta.lastSyncAt))}</button>` : '<button class="sync-pill bad" data-act="sync">Not synced</button>';
}
// ───────────── finance views (brokerage-style) ─────────────
const RANGES = { '1W': 7, '1M': 30, '3M': 91, '1Y': 365, All: 0 };
const dayStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const asDate = s => new Date(`${String(s).slice(0, 10)}T12:00:00`);
const niceDay = s => asDate(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(String(s).slice(0, 4) === todayStr().slice(0, 4) ? {} : { year: 'numeric' }) });
const signed = cents => `${cents < 0 ? '−' : '+'}${money(Math.abs(cents))}`;

// Bank descriptors ("VISA DDA PUR AP 443106   NJTRANSIT MOBILE   973 ...") become readable names. Display only.
export function prettyMerchant(raw) {
  let text = String(raw || '').trim().replace(/^(visa dda (pur|ref)( ap)?|dda (purchase|pur)( ap)?|debit card (purchase|credit)|pos (purchase|debit)|ach (debit|credit|deposit))\s+(x?\d{4,}\s+)?/i, '');
  text = text.split(/\s{2,}/)[0];
  const words = text.split(' ');
  while (words.length > 1 && /^(?=.*\d)[A-Z0-9#*-]{3,}$/i.test(words.at(-1))) words.pop();
  text = words.join(' ').replace(/[\s*#-]+$/, '') || String(raw || 'Transaction');
  return text === text.toUpperCase() ? text.toLowerCase().replace(/(^|[\s\-/&.])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/\b(Atm|Td|Nj|Pa|Usa)\b/g, w => w.toUpperCase()) : text;
}

// Daily balance history, worked backwards from today's balance through the recorded transactions.
function history(f, days) {
  const byDay = new Map(), openIds = new Set(f.open.map(a => a.id));
  for (const t of f.recent) if (openIds.has(t.accountId)) byDay.set(t.date, (byDay.get(t.date) || 0) + t.amountCents);
  const today = asDate(todayStr()), first = f.recent.length ? asDate(f.recent.at(-1).date) : today;
  const span = Math.max(1, days || Math.round((today - first) / 864e5) + 1);
  const points = [];
  let value = f.netWorth;
  for (const [day, sum] of byDay) if (day > todayStr()) value -= sum;
  for (let i = 0; i <= span; i++) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const key = dayStr(d);
    points.push({ day: key, value });
    value -= byDay.get(key) || 0;
  }
  return points.reverse();
}
function chartSvg(points) {
  const W = 360, H = 150, min = Math.min(...points.map(p => p.value)), max = Math.max(...points.map(p => p.value)), span = max - min || 1;
  const x = i => (i / (points.length - 1 || 1)) * W, y = v => 8 + (1 - (v - min) / span) * (H - 16);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.value).toFixed(1)}`).join('');
  const tone = points.at(-1).value >= points[0].value ? 'up' : 'down';
  return `<svg id="chart" class="chart ${tone}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Balance over time">
    <line class="base" x1="0" x2="${W}" y1="${y(points[0].value)}" y2="${y(points[0].value)}"/><path d="${line}"/><line class="cursor" x1="-9" x2="-9" y1="0" y2="${H}"/></svg>`;
}
function hero(f) {
  const range = S.range || '1M', points = history(f, RANGES[range]);
  S.points = points;
  const change = points.at(-1).value - points[0].value, percent = points[0].value > 0 ? ` (${(Math.abs(change) / points[0].value * 100).toFixed(2)}%)` : '';
  S.heroText = { value: money(f.netWorth), sub: `${signed(change)}${percent} · ${range === 'All' ? 'all time' : `past ${{ '1W': 'week', '1M': 'month', '3M': '3 months', '1Y': 'year' }[range]}`}`, tone: change >= 0 ? 'up' : 'down' };
  return `<section class="hero"><p class="label">Total balance</p><p class="big" id="heroValue">${S.heroText.value}</p><p class="delta ${S.heroText.tone}" id="heroSub">${esc(S.heroText.sub)}</p>
    ${chartSvg(points)}
    <div class="ranges" role="group" aria-label="Chart range">${Object.keys(RANGES).map(r => `<button data-act="range" data-range="${r}" aria-pressed="${r === range}" class="${S.heroText.tone}">${r}</button>`).join('')}</div></section>`;
}
function wireChart() {
  const svg = $('#chart'); if (!svg) return;
  const value = $('#heroValue'), sub = $('#heroSub'), cursor = svg.querySelector('.cursor');
  const move = e => {
    const box = svg.getBoundingClientRect(), i = Math.round(Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * (S.points.length - 1));
    const p = S.points[i], cx = (i / (S.points.length - 1 || 1)) * 360;
    cursor.setAttribute('x1', cx); cursor.setAttribute('x2', cx);
    value.textContent = money(p.value); sub.textContent = niceDay(p.day);
  };
  const reset = () => { cursor.setAttribute('x1', -9); cursor.setAttribute('x2', -9); value.textContent = S.heroText.value; sub.textContent = S.heroText.sub; };
  svg.addEventListener('pointerdown', move); svg.addEventListener('pointermove', move);
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) svg.addEventListener(type, reset);
}

let txQuery='', txLimit=40;
const txNumber=t=>'#'+String(t.id).slice(0,8).toUpperCase();
function historyView(f){
  const q=txQuery.trim().toLowerCase();
  const rows=q?f.recent.filter(t=>[t.merchant,prettyMerchant(t.merchant),t.category,t.date,f.names.get(t.accountId),
    t.estimate?'':txNumber(t),t.amountCents==null?'':money(Math.abs(t.amountCents))].join(' ').toLowerCase().includes(q)):f.recent;
  return (rows.length>txLimit||q?'<p class="muted" role="status">'+(q&&rows.length<=txLimit?rows.length+' match'+(rows.length===1?'':'es'):'Showing '+Math.min(rows.length,txLimit)+' of '+rows.length)+'</p>':'')+
    (rows.length?txRows(rows.slice(0,txLimit),f):'<p class="empty">'+(q?'No matching activity.':'No activity yet.')+'</p>')+
    (rows.length>txLimit?'<button class="btn" data-act="moreTx">Show '+Math.min(rows.length-txLimit,40)+' older</button>':'');
}
function txRows(list, f, { byDay = true } = {}) {
  let last = '';
  return list.map(t => {
    const name = prettyMerchant(t.merchant), head = byDay && t.date !== last ? `<h3 class="day">${esc(niceDay(t.date))}</h3>` : '';
    last = t.date;
    if(t.estimate)return `${head}<div class="item"><span class="avatar a3">≈</span><span class="t">${esc(name)}</span><span class="v">${t.amountCents==null?'Needs review':'≈ −'+money(Math.abs(t.amountCents))}</span><span class="s">${esc(t.category)}</span></div>`;
    return `${head}<button class="item" data-act="editTx" data-id="${esc(t.id)}"><span class="avatar a${(name.charCodeAt(0) || 0) % 6}">${esc(name[0] || '?')}</span>
      <span class="t">${esc(name)}</span><span class="v ${t.amountCents > 0 ? 'up' : ''}">${t.amountCents < 0 ? '−' : '+'}${money(Math.abs(t.amountCents))}</span>
      <span class="s">${esc(byDay ? txNumber(t)+' · '+(t.category || 'Uncategorized') : `${niceDay(t.date)} · ${t.category || 'Uncategorized'}`)}</span></button>`;
  }).join('') || '<div class="empty">No transactions yet.</div>';
}
function accountsBlock(f) {
  const loans = live(S.P.finance.loans);
  return `<section class="block"><h2>Accounts</h2>${f.open.map(a => `<div class="item"><span class="avatar a0">${esc((a.institution || a.name || '?')[0])}</span><span class="t">${esc(a.name)}</span><span class="v">${money(f.balance(a))}</span><span class="s">${esc(a.type)}</span></div>`).join('') || '<div class="empty">No accounts. Add them in Personal Hub on your PC.</div>'}</section>
    ${loans.length ? `<section class="block"><h2>Loans <span>${money(f.debt)}</span></h2>${loans.map(l => `<div class="item"><span class="avatar a3">%</span><span class="t">${esc(l.name)}</span><span class="v">${money(Math.round((Number(l.balance) || 0) * 100))}</span><span class="s">${esc(String(l.apr ?? '—'))}% APR</span></div>`).join('')}</section>` : ''}`;
}
function monthBars(f) {
  // One rule everywhere: confirmed bank transactions are the totals; receipts still waiting for the bank are drawn separately (dashed).
  const months = [], now = new Date();
  for (let i = 5; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push({ key: `${d.getFullYear()}-${pad(d.getMonth() + 1)}`, label: d.toLocaleDateString('en-US', { month: 'short' }), total: 0, pending: 0 }); }
  for (const t of f.recent) {
    const m = months.find(x => String(t.date).startsWith(x.key)); if (!m) continue;
    if (t.estimate) { if (t.amountCents != null) m.pending += Math.abs(t.amountCents); }
    else if (t.amountCents < 0) m.total -= t.amountCents;
  }
  const max = Math.max(1, ...months.map(m => m.total + m.pending)), anyPending = months.some(m => m.pending > 0);
  const label = m => `${m.label} ${money(m.total)}${m.pending ? ` plus ${money(m.pending)} pending` : ''}`;
  return `<svg class="bars" viewBox="0 0 360 150" role="img" aria-label="Spending for the last six months. ${months.map(label).join('. ')}">${months.map((m, i) => { const h = Math.max(3, (m.total / max) * 100), ph = (m.pending / max) * 100, x = i * 60 + 12;
    return `<rect x="${x}" y="${122 - h}" width="36" height="${h}" rx="6" class="${i === 5 ? 'now' : ''}"/>${ph > 0 ? `<rect class="pend" x="${x + .75}" y="${122 - h - ph}" width="34.5" height="${Math.max(2, ph)}" rx="4"/>` : ''}<text x="${x + 18}" y="142">${m.label}</text><text class="amt" x="${x + 18}" y="${115 - h - ph}">$${Math.round(m.total / 100).toLocaleString('en-US')}</text>`; }).join('')}</svg>${anyPending ? '<p class="legend">Dashed bar: receipts still waiting for your bank</p>' : ''}`;
}

function appCounts() { const c = Object.fromEntries(STATUSES.map(s => [s, 0])); for (const a of live(S.P.career.applications)) c[a.status] = (c[a.status] || 0) + 1; return c; }

function tabOverview() {
  const f = finance(), c = appCounts(), total = Object.values(c).reduce((a, b) => a + b, 0);
  return `${hero(f)}${accountsBlock(f)}
    <section class="block"><h2>Recent activity</h2>${txRows(f.recent.slice(0, 5), f, { byDay: false })}</section>
    <section class="block"><h2>Career <span>${total} total</span></h2><div class="pills wrap">${['applied', 'oa', 'interview', 'offer', 'rejected'].map(s => `<span class="pill" aria-pressed="false">${LABEL[s]}<b>${c[s]}</b></span>`).join('')}</div></section>`;
}
function tabFinance() {
  const f = finance(), items = f.recent.length;
  return `<section class="hero"><p class="label">Spent this month</p><p class="big">${money(f.spend)}</p><p class="delta muted">${money(f.income)} in${f.rate == null ? '' : ` \u00b7 ${pct(f.rate)} saved`}</p>${f.pending ? `<p class="delta pend-note">+ ${money(f.pending)} pending, not yet in your bank</p>` : ''}${monthBars(f)}</section>
    ${f.budgets.length ? `<section class="block"><h2>Budgets</h2>${f.budgets.map(b => { const r = b.limitCents ? b.spent / b.limitCents : 0; return `<div class="bar"><div class="l"><span>${esc(b.category)}</span><span class="${r > 1 ? 'down' : ''}">${money(b.spent)} / ${money(b.limitCents)}</span></div><progress class="${r > 1 ? 'over' : r > .85 ? 'near' : ''}" max="100" value="${Math.min(100, Math.round(r * 100))}"></progress></div>`; }).join('')}</section>` : ''}
    <section class="block"><h2>Activity <span>${items} item${items === 1 ? '' : 's'}${f.pendingCount ? ` \u00b7 ${f.pendingCount} pending` : ''}</span></h2>
      <div class="searchrow"><input id="txSearch" type="search" aria-label="Search all activity" placeholder="Search activity" value="${esc(txQuery)}" autocomplete="off" autocapitalize="off"><button class="iconbtn" type="button" data-act="receipt" aria-label="Scan receipt">${CAMERA}</button><button class="iconbtn add" type="button" data-act="addTx" aria-label="Add transaction">+</button></div>
      <button class="btn" data-act="retryPhotos" ${uploading || !queuedCount ? "hidden" : ""}>Retry queued uploads</button>
      <p class="muted" role="status" id="photoStatus">${esc(photoStatus)}</p>
      <div id="txHistory">${historyView(f)}</div></section>`;
}
function careerList() {
  const q = S.q.trim().toLowerCase();
  const list = live(S.P.career.applications).filter(a => (S.filter === 'all' || a.status === S.filter) && (!q || [a.company, a.title, a.location, a.notes].some(x => String(x || '').toLowerCase().includes(q))))
    .sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)));
  return list.map(a => `<button class="row" data-act="editApp" data-id="${esc(a.id)}"><span class="t">${esc(a.company)}</span><span class="badge ${esc(a.status)}">${esc(LABEL[a.status] || a.status)}</span><span class="s">${esc(a.title)}${a.location ? ` · ${esc(a.location)}` : ''}</span><span class="s">${esc(String(a.updatedAt).slice(0, 10))}</span></button>`).join('') || '<div class="empty">No matching applications.</div>';
}
function tabCareer() {
  const c = appCounts(), all = Object.values(c).reduce((a, b) => a + b, 0);
  return `<div class="pills" role="group" aria-label="Filter by status"><button class="pill" data-act="filter" data-status="all" aria-pressed="${S.filter === 'all'}">All<b>${all}</b></button>${STATUSES.map(s => `<button class="pill" data-act="filter" data-status="${s}" aria-pressed="${S.filter === s}">${LABEL[s]}<b>${c[s]}</b></button>`).join('')}</div>
    <div class="searchrow two"><input id="careerSearch" type="search" aria-label="Search applications" placeholder="Search company, title, notes" value="${esc(S.q)}" autocomplete="off" autocapitalize="off"><button class="iconbtn add" type="button" data-act="addApp" aria-label="Add application">+</button></div>
    <section class="card" id="careerList">${careerList()}</section>`;
}
function tabSync() {
  const m = S.meta, count = live(S.P.finance.transactions).length, bad = m.lastOk === false || m.dirty;
  const state = S.syncing ? 'Syncing\u2026' : m.lastOk === false ? 'Last sync failed. See the log below.' : m.dirty ? 'Edits waiting to sync.' : m.lastSyncAt ? `Last synced ${ago(m.lastSyncAt)}` : 'Not synced yet';
  const log = S.logAll ? m.log : m.log.slice(0, 3);
  return `<section class="card setgroup">
      <div class="setrow"><div class="txt"><b>Sync</b><small class="${bad ? 'warn' : ''}">${esc(state)} \u00b7 ${count} transactions on phone${navigator.onLine ? '' : ' \u00b7 offline'}</small></div><button class="btn primary sm" data-act="sync" data-manual="1" ${S.syncing ? 'disabled' : ''}>Sync now</button></div>
      <div class="setrow"><div class="txt"><b>Photos &amp; videos</b><small>Send to your PC. Videos up to ${MAX_VIDEO_MB} MB. Keep the app open until done.</small></div><button class="btn sm" type="button" data-act="photo" ${uploading ? 'disabled' : ''}>Send</button></div>
      <div class="setextra"><button class="btn" data-act="retryPhotos" ${uploading || !queuedCount ? 'hidden' : ''}>Retry queued uploads</button><p class="muted small" role="status" id="photoStatus">${esc(photoStatus)}</p></div>
      <div class="setrow"><div class="txt"><b>Location for my PC</b><small>Encrypted, sent when you open the app or tap to pay. Not live tracking. Turning it off deletes queued locations.</small></div>${sw(S.locOn, S.locOn ? 'locOff' : 'locOn', 'Share location with my PC')}</div>
      <div class="setextra">${S.locOn ? '<div class="btns two"><button class="btn" data-act="locNow">Share now</button><button class="btn" data-act="locImport">Import Apple Pay taps</button></div>' : ''}<p class="muted small" role="status">${esc(S.locStatus || '')}</p></div>
      ${S.bioOk ? `<div class="setrow"><div class="txt"><b>Face ID</b><small>${S.bio ? 'Unlock with Face ID. The passphrase still works.' : 'Unlock without typing the passphrase.'}</small></div>${sw(!!S.bio, S.bio ? 'bioOff' : 'bioOn', 'Unlock with Face ID')}</div>` : ''}
    </section>
    <section class="card"><h2>Recent activity</h2><ul class="log">${log.map(e => `<li class="${e.ok ? '' : 'bad'}"><time>${esc(new Date(e.at).toLocaleString())}</time>${esc(e.message)}</li>`).join('') || '<li>No syncs yet.</li>'}</ul>${m.log.length > 3 ? `<button class="linkbtn wide" type="button" data-act="logAll">${S.logAll ? 'Show fewer' : `Show all (${m.log.length})`}</button>` : ''}</section>
    <section class="card"><button class="disclose" type="button" data-act="adv" aria-expanded="${S.adv ? 'true' : 'false'}">Advanced<span aria-hidden="true">${S.adv ? '\u25b4' : '\u25be'}</span></button>${S.adv ? `<div class="pad form">
      <div class="btns two"><button class="btn" data-act="lock">Lock vault</button><button class="btn danger" data-act="clearToken">Clear token</button></div>
      <button class="btn danger" data-act="forget">Forget this phone</button>
      <p class="muted small">Changed the vault passphrase on your PC? Forget this phone and pair again.</p>
      <p class="muted small">App version ${APP_VERSION} \u00b7 Vault <span class="mono">${esc(S.cfg.repo)}</span> \u00b7 Device <span class="mono">${esc(S.cfg.deviceId)}</span>${S.cfg.token ? '' : ' \u00b7 <span class="warn">no token saved</span>'}</p></div>` : ''}</section>`;
}
const music = createMusic({ getCfg: () => S.cfg, esc, toast, rerender: () => { if (S.P && S.pass && S.tab === 'music' && !sheet.open) render(); } });
const TABS = { overview: tabOverview, finance: tabFinance, career: tabCareer, music: () => music.view(), sync: tabSync };

function render() {
  if (!S.P || !S.pass) { document.body.classList.remove('on-music'); return gate(); }
  const active = document.activeElement?.id, caret = document.activeElement?.selectionStart;
  app.innerHTML = `<div class="shell"><header class="top">${LOGO}<h1>${{ overview: 'Home', finance: 'Spending', career: 'Career', music: 'Music', sync: 'Sync' }[S.tab]}</h1><span class="sp"></span>${pill()}</header>
    <main>${TABS[S.tab]()}</main>
    <nav class="tabbar" aria-label="Sections">${Object.keys(TABS).map(t => `<button data-act="tab" data-tab="${t}" ${S.tab === t ? 'aria-current="page"' : ''}>${ICON[t]}<span>${{ overview: 'Home', finance: 'Spending', career: 'Career', music: 'Music', sync: 'Sync' }[t]}</span></button>`).join('')}</nav></div>`;
  wireChart();
  document.body.classList.toggle('on-music', S.tab === 'music');
  if (active === 'careerSearch'||active==='txSearch') { const el = document.getElementById(active); if(el){el.focus({preventScroll:true}); el.setSelectionRange(caret, caret);} }
}

// ───────────── sheets ─────────────
function openSheet(html, onSubmit) {
  sheet.innerHTML = html; sheet.onsubmit = e => { e.preventDefault(); onSubmit(sheet.querySelector('form'), e.submitter); };
  if (!sheet.open) sheet.showModal();
}
const closeSheet = () => { if (sheet.open) sheet.close(); };
sheet.addEventListener('close', () => { sheet.innerHTML = ''; render(); });
sheet.addEventListener('click', e => { if (e.target === sheet) closeSheet(); if (e.target.closest('[data-act="close"]')) closeSheet(); });

function addTxSheet(existing) {
  const f = finance(); if (!f.open.length) return toast('No accounts yet. Sync from your PC first.');
  const t = existing, out = !t || t.amountCents < 0;
  openSheet(`<form class="form"><h2>${t ? 'Transaction' : 'Add transaction'}</h2>
    <div class="seg"><label><input type="radio" name="kind" value="out" ${out ? 'checked' : ''}><span>EXPENSE</span></label><label><input type="radio" name="kind" value="in" ${out ? '' : 'checked'}><span>INCOME</span></label></div>
    <label>Amount<input name="amount" inputmode="decimal" placeholder="0.00" value="${t ? (Math.abs(t.amountCents) / 100).toFixed(2) : ''}" required autofocus></label>
    <label>Merchant<input name="merchant" value="${esc(t?.merchant || '')}" autocomplete="off" placeholder="Optional"></label>
    <label>Account<select name="account">${f.open.map(a => `<option value="${esc(a.id)}" ${(t?.accountId || S.meta.lastAccount) === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
    <label>Category<input name="category" list="cats" value="${esc(t?.category || '')}" autocomplete="off" placeholder="Auto"></label><datalist id="cats">${f.categories.map(c => `<option value="${esc(c)}">`).join('')}</datalist>
    <label>Date<input name="date" type="date" value="${esc(t?.date || todayStr())}" required></label>
    <div class="btns ${t ? 'two' : ''}"><button class="btn primary" type="submit" value="save">Save</button>${t ? '<button class="btn danger" type="submit" value="delete">Delete</button>' : ''}</div>
    <button class="btn" type="button" data-act="close">Cancel</button></form>`, (form, submitter) => {
    if (submitter?.value === 'delete') { remove(S.P, 'finance', 'transactions', t.id); closeSheet(); return commit(); }
    const cents = parseCents(form.amount.value);
    if (!cents) return toast('Enter an amount.');
    let category = form.category.value.trim();
    const merchant = form.merchant.value.trim() || category || (form.kind.value === 'in' ? 'Income' : 'Expense');
    if (!category) { const m = merchant.toLowerCase(); category = live(S.P.finance.rules).sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)).find(r => m.includes(String(r.pattern).toLowerCase()))?.category || null; }
    S.meta.lastAccount = form.account.value;
    upsert(S.P, 'finance', 'transactions', { id: t?.id || uuid(), accountId: form.account.value, date: form.date.value, amountCents: form.kind.value === 'in' ? cents : -cents, merchant, category, tags: t?.tags || [], notes: t?.notes ?? null, createdAt: t?.createdAt || new Date().toISOString() });
    closeSheet(); commit();
  });
}
function appSheet(existing) {
  const a = existing;
  openSheet(`<form class="form"><h2>${a ? esc(a.company) : 'Add application'}</h2>
    ${a ? '' : '<label>Company<input name="company" required autofocus autocomplete="off"></label><label>Job title<input name="title" required autocomplete="off"></label><label>Location<input name="location" autocomplete="off"></label>'}
    ${a ? `<p class="muted">${esc(a.title)}${a.location ? ` · ${esc(a.location)}` : ''}</p>` : ''}
    <div class="status-grid" role="group" aria-label="Status">${STATUSES.map(s => `<button class="btn" type="button" data-act="pickStatus" data-status="${s}" aria-pressed="${(a?.status || 'applied') === s}">${LABEL[s]}</button>`).join('')}</div>
    <input type="hidden" name="status" value="${esc(a?.status || 'applied')}">
    <label>Notes<textarea name="notes">${esc(a?.notes || '')}</textarea></label>
    <div class="btns ${a ? 'two' : ''}"><button class="btn primary" type="submit" value="save">Save</button>${a ? '<button class="btn danger" type="submit" value="delete">Delete</button>' : ''}</div>
    <button class="btn" type="button" data-act="close">Cancel</button></form>`, (form, submitter) => {
    const nowIso = new Date().toISOString();
    if (submitter?.value === 'delete') { remove(S.P, 'career', 'applications', a.id); closeSheet(); return commit(); }
    const status = form.status.value, notes = form.notes.value.trim() || null;
    if (a) {
      if (status === a.status && notes === (a.notes ?? null)) return closeSheet();
      upsert(S.P, 'career', 'applications', { id: a.id, status, notes, appliedAt: a.appliedAt || (status !== 'queued' ? nowIso : null) });
      if (status !== a.status) upsert(S.P, 'career', 'events', { id: uuid(), applicationId: a.id, type: 'status_change', summary: `Status: ${a.status} → ${status} (iPhone)`, sourceUrl: null, createdAt: nowIso });
    } else {
      const company = form.company.value.trim(), title = form.title.value.trim();
      if (!company || !title) return toast('Company and title are required.');
      const id = uuid();
      upsert(S.P, 'career', 'applications', { id, company, title, requisitionId: null, jobUrl: null, location: form.location.value.trim() || null, payRange: null, status, notes, queuedAt: nowIso, appliedAt: status === 'queued' ? null : nowIso });
    }
    closeSheet(); commit();
  });
}

// ───────────── in-app QR scanner (jsQR, vendored in jsqr.js) ─────────────
let scanStream = null;
async function scanQr() {
  if (!navigator.mediaDevices?.getUserMedia || !window.jsQR) return fail('Scanning is not available here. Use "Or paste a setup code" instead.');
  const overlay = document.createElement('div'); overlay.className = 'scanner';
  overlay.innerHTML = '<video playsinline muted></video><div class="scan-frame"></div><p class="scan-hint">Point the camera at the QR code on your PC</p><button class="btn" type="button">Cancel</button>';
  document.body.append(overlay);
  const video = overlay.querySelector('video'), canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
  let stopped = false;
  const close = () => { stopped = true; scanStream?.getTracks().forEach(t => t.stop()); scanStream = null; overlay.remove(); };
  overlay.querySelector('button').addEventListener('click', close);
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    video.srcObject = scanStream; await video.play();
  } catch { close(); return fail('Camera access was blocked. Allow the camera for this app, or paste a setup code instead.'); }
  const tick = () => {
    if (stopped) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, 800 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const hit = window.jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
      const pairing = hit?.data ? parsePairing(hit.data) : null;
      if (pairing) {
        close();
        if (pairing.pass) return connectWith(pairing, pairing.pass);
        S.pairing = pairing; S.error = ''; return render();
      }
    }
    requestAnimationFrame(tick);
  };
  tick();
}

// ───────────── photos for the PC ─────────────
// Queue encrypted originals before attempting OCR or network transfer.
let sendingUntil = 0;
let uploading = false;
// GitHub blobs max out at 100 MB; the encrypted envelope is ~1.8x the video size (base64 twice).
const MAX_VIDEO_MB = 48;
const isVideo = file => /^video\//.test(file.type) || /\.(mov|mp4|m4v|3gp)$/i.test(file.name || '');
const videoExt = file => (/\.(mov|mp4|m4v|3gp)$/i.exec(file.name || '')?.[1] || (file.type === 'video/quicktime' ? 'mov' : 'mp4')).toLowerCase();
async function prepareVideo(file) {
  if (file.size > MAX_VIDEO_MB * 1048576) throw new Error(`Video is ${Math.round(file.size / 1048576)} MB; the limit is ${MAX_VIDEO_MB} MB. Trim it first.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  return { video: toB64(bytes), ext: videoExt(file), mime: file.type || 'video/mp4' };
}

let photoStatus = '';

function showTransfer(message) {
  photoStatus = message;
  const status = document.getElementById('photoStatus');
  if (status) status.textContent = message;
  const picker = document.querySelector('[data-act="photo"]');
  const retry = document.querySelector('[data-act="retryPhotos"]');
  if (picker) picker.disabled = uploading;
  if (retry) retry.hidden = uploading || !queuedCount;
}

async function prepareImage(file, kind) {
  let bitmap, url;
  const canvas = document.createElement('canvas');
  try {
    try {bitmap=await createImageBitmap(file, { imageOrientation: 'from-image' });}
    catch {
      // Some phone photo formats are supported by the image element only.
      bitmap=new Image();
      url=URL.createObjectURL(file);
      bitmap.src=url;
      await bitmap.decode();
    }
    const [side, quality] = kind === 'receipt' ? [2400, .75] : [4032, .92];
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', quality).split(',')[1];
    if (!image) throw new Error('Could not encode photo');
    return image;
  } finally {
    bitmap?.close?.();
    if(url)URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

// Encrypted outbox. Keep one record per photo so retries never load a whole album.
const boxKey = cfg => 'outbox/'+cfg.deviceId+'/';
const outKeys = async cfg => (await kvTx('readonly',s=>s.getAllKeys())).filter(k=>String(k).startsWith(boxKey(cfg)));
let localTickets=[], queuedCount=0;
async function readBox(cfg) {
  const keys=await outKeys(cfg), tickets=[];
  let count=0;
  for(const key of keys){
    if(S.cfg!==cfg || !S.pass) return;
    // New media keys carry their type so counting a batch doesn't read every image.
    if(key.startsWith(boxKey(cfg)+'media/')){count++;continue;}
    const entry=await kv.get(key);
    if(!entry)continue;
    if(entry.envelope) count++;
    if(entry.kind!=='receipt') continue;
    const id='receipt-'+entry.id;
    if(!entry.envelope && S.P.finance.receiptActivity.some(x=>x.id===id)){
      await kv.del(key); continue;
    }
    if(entry.summary) {
      try {
        tickets.push({...await decryptVault(entry.summary,S.pass),id,
          stage:entry.envelope?'Receipt · queued on phone':'Receipt · waiting for PC'});
      } catch { /* Do not let a damaged preview block the rest of the queue. */ }
    }
  }
  if(S.cfg!==cfg || !S.pass)return;
  localTickets=tickets;queuedCount=count;
  if(count)photoStatus=count+' queued on phone · automatic retry when online';
  else if(tickets.length)photoStatus='Receipt delivered to encrypted inbox · waiting for PC';
  render();
}

async function deliver(cfg,key) {
  const entry=await kv.get(key);
  if(!entry?.envelope || S.cfg!==cfg || !S.pass || !cfg.token) return;
  const {kind,id,envelope}=entry;
  const progress='upload-progress/'+cfg.deviceId+'/'+id;
  const checkpoint=await kv.get(progress);
  if(S.cfg!==cfg || !S.pass || !cfg.token)return;
  await sendToInbox({repo:cfg.repo,token:cfg.token,kind,id,envelope,checkpoint,
    saveProgress: async data=>{
      if(S.cfg===cfg && S.pass){
        try {await kv.set(progress,data);} catch { /* The original still supports a full retry. */ }
      }
    }});
  if(S.cfg!==cfg)return;
  if(kind==='receipt')await kv.set(key,{kind,id,summary:entry.summary});
  else await kv.del(key);
  try {await kv.del(progress);} catch { /* A stale progress key cannot trigger another upload. */ }
  if(S.cfg===cfg && S.pass)logLine(true,'Encrypted '+kind+' delivered to the PC inbox');
  return true;
}

let retryTimer, retryDelay=3000, resumeAfter;
function retryTransfers(){
  clearTimeout(retryTimer);
  if(!queuedCount){retryDelay=3000;return;}
  if(!navigator.onLine || !S.pass || !S.cfg?.token)return;
  retryTimer=setTimeout(()=>{if(!document.hidden)void flushBox();},retryDelay);
  retryDelay=Math.min(60000,retryDelay*2);
}

async function flushBox(){
  if(uploading || !S.pass || !S.cfg?.token || !S.P)return;
  if(document.querySelector('.receipt-camera')){retryTransfers();return;}
  const cfg=S.cfg;
  if(!queuedCount)return;
  let delivered=0, failure='', networkFailures=0;
  uploading=true;
  try {
    const keys=navigator.onLine?await outKeys(cfg):[];
    // Receipts first. A failed large file must not starve later items.
    const offset=keys.indexOf(resumeAfter)+1;
    if(offset)keys.push(...keys.splice(0,offset));
    resumeAfter=undefined;
    keys.sort((a,b)=>Number(a.includes('/media/'))-Number(b.includes('/media/')));
    for(const key of keys){
      if(!S.pass || S.cfg!==cfg)break;
      try {
        if(await deliver(cfg,key)){
          delivered++;networkFailures=0;
          showTransfer(delivered+' of '+queuedCount+' delivered to encrypted inbox');
        }
      } catch(e){
        failure=e.status?'GitHub HTTP '+e.status:e.code==='private-required'?'Private destination unverified':e.code==='unconfirmed'?'Delivery unconfirmed':'Connection interrupted';
        if(!navigator.onLine || e.code==='private-required' || [401,403,429].includes(e.status)){
          retryDelay=60000;break;
        }
        // Avoid waiting for an entire album of timeouts during an outage.
        if(!e.status && ++networkFailures>=2){resumeAfter=key;break;}
      }
    }
    if(S.pass && S.cfg===cfg){
      if(delivered){photoStatus='Delivered to encrypted inbox · PC can collect when online';persist();}
      await readBox(cfg);
      if(failure && queuedCount){
        photoStatus=queuedCount+' queued on phone · '+failure+' · will retry';
        if(S.meta.log[0]?.message!==photoStatus){logLine(false,photoStatus);persist();}
      }
    }
  } catch(e){toast('Could not read the phone outbox.');}
  finally{uploading=false;showTransfer(photoStatus);retryTransfers();}
}

async function uploadImages(kind, items) {
  if(uploading || !S.cfg?.token || !S.pass)return toast('Wait for sync or unlock the phone.');
  const cfg=S.cfg;
  uploading=true;sendingUntil=Infinity;
  let failed=0, sent=0, pipeline=Promise.resolve(), interrupted=false;
  try {
    for(const [i,item] of items.entries()){
      if(S.cfg!==cfg || !S.pass)return;
      showTransfer('Saving '+(i+1)+' of '+items.length+' on phone…');
      try {
        const movie=kind==='photo' && isVideo(item.file);
        const type=movie?'video':kind, key=boxKey(cfg)+(kind==='receipt'?'':'media/')+item.id;
        const media=movie?await prepareVideo(item.file):{image:await prepareImage(item.file,kind)};
        if(S.cfg!==cfg || !S.pass)return;
        // Run the local reader while encrypting and persisting the original.
        // The upload deadline runs from capture, not after the storage writes.
        const started=Date.now();
        const scan=kind==='receipt'?scanTicket('data:image/jpeg;base64,'+media.image).catch(()=>null):null;
        const seal=data=>encryptVault(data,S.pass,{deviceId:cfg.deviceId});
        const payload={kind:type,...media,takenAt:item.takenAt};
        const entry={id:item.id,kind:type,envelope:await seal(payload)};
        const summary={date:todayStr(),createdAt:new Date().toISOString()};
        if(kind==='receipt')entry.summary=await seal(summary);
        if(S.cfg!==cfg || !S.pass)return;
        await kv.set(key,entry);
        if(kind==='photo' && !movie && items.length>1 && navigator.onLine){
          // Overlap one network write with preparation of the next image.
          // Hold keys only, and never encode two full-size images at once.
          pipeline=pipeline.then(async()=>{
            if(interrupted || S.cfg!==cfg || !S.pass || !navigator.onLine)return;
            try {
              if(await deliver(cfg,key)){
                sent++;
                showTransfer(sent+' of '+items.length+' delivered to encrypted inbox');
              }
            }catch{interrupted=true;} // persisted item is retried by flushBox
          });
        }
        if(kind==='receipt'){
          // Keep the original queued even if the OCR worker stalls.
          await readBox(cfg).catch(()=>{});
          showTransfer('Receipt saved on phone · reading total…');
          let deadline;
          try {
            const fields=await Promise.race([scan,
              new Promise(resolve=>{deadline=setTimeout(()=>resolve(null),Math.max(0,5000-(Date.now()-started)))})]);
            if(S.cfg!==cfg || !S.pass)return;
            if(!fields)continue;
            const info={...summary,...fields,date:fields.date||summary.date};
            entry.summary=await seal(info);
            entry.envelope=await seal({...payload,estimate:info});
            if(S.cfg===cfg && S.pass) await kv.set(key,entry);
          } catch { /* The original is durable. Desktop OCR gets another chance. */ }
          finally {clearTimeout(deadline);}
        }
      } catch(e){failed++;toast(e.message||'Could not save image');}
    }
  } finally {
    await pipeline;
    uploading=false;sendingUntil=0;
    if(S.cfg===cfg && S.pass){
      if(sent){persist();photoStatus=sent+' delivered to encrypted inbox';}
      try {await readBox(cfg);} catch {queuedCount+=items.length-failed-sent;}
      await flushBox();
      if(failed)showTransfer(failed+' could not be saved. Select those files again.');
      toast(photoStatus);
    }
  }
}
function sendImage(kind) {
  if (uploading) return toast('A transfer is already running.');
  if (!S.cfg?.token) return toast('No token on this phone. Pair again.');
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = kind === 'photo' ? 'image/*,video/*' : 'image/*';
  input.multiple = kind === 'photo';
  sendingUntil = Date.now() + 10 * 60_000;
  input.oncancel = () => { sendingUntil = 0; };
  input.onchange = () => {
    sendingUntil = 0;
    const items = Array.from(input.files, file => ({
      file, id: uuid(), takenAt: new Date(file.lastModified || Date.now()).toISOString()
    }));
    if (items.length) uploadImages(kind, items);
  };
  input.click();
}

// ───────────── actions ─────────────
// ───────────── location for the PC ─────────────
// Points are encrypted with the vault passphrase and sent through the same private inbox as photos. They queue on
// this phone only while waiting to send. Turning sharing off deletes the queue.
let lastOpenFix = 0;
const locQueue = createLocationQueue({
  kv,
  canSend: () => S.locOn && S.pass && S.cfg?.token && navigator.onLine,
  send: async payload => { const cfg = S.cfg; await sendToInbox({ repo: cfg.repo, token: cfg.token, kind: 'loc', envelope: await encryptVault(payload, S.pass, { deviceId: cfg.deviceId }), id: uuid() }); },
  log: (ok, message) => { logLine(ok, message); persist(); }
});
async function locFlush() {
  if (!S.locOn || !S.pass || !S.cfg?.token || !navigator.onLine) return { taps: 0, other: 0, error: null };
  const r = await locQueue.flush();
  if (r.error) {
    S.locStatus = r.error.code === 'network' || !navigator.onLine ? 'Offline. Locations will send later.' : r.error.message || 'Could not send location';
    if (S.locStatus !== 'Offline. Locations will send later.') { logLine(false, `Could not send location: ${S.locStatus}`); persist(); }
  } else S.locStatus = 'Location sent to your PC.';
  if (S.tab === 'sync') render();
  return r;
}
async function locAdd(points) { await locQueue.add(points); return locFlush(); }
async function locOpen() {
  if (!S.locOn || !S.pass || Date.now() - lastOpenFix < 10 * 60_000) return locFlush();
  lastOpenFix = Date.now();
  try { await locAdd([await captureNow('open')]); } catch { /* no fix this time; stay quiet */ }
}
async function locSetOn(on) {
  S.locOn = on; await kv.set('locOn', on);
  if (!on) { await locQueue.clear(); S.locStatus = 'Location sharing is off. Delete saved locations on your PC in Settings.'; }
  else { S.locStatus = ''; lastOpenFix = 0; }
  render(); if (on) locOpen();
}
async function locNow() {
  S.locStatus = 'Getting your location\u2026'; render();
  try { await locAdd([await captureNow('manual')]); toast('Location sent'); }
  catch (error) { S.locStatus = error.message; render(); }
}
function locImport() {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = 'text/plain,.txt,.csv';
  input.addEventListener('change', async () => {
    const file = input.files?.[0]; if (!file) return;
    if (file.size > 1048576) { S.locStatus = 'That file is too big to be a tap log.'; return render(); }
    const result = await locQueue.importTaps(await file.text());
    if (result.error && result.error.code !== 'network') logLine(false, `Could not send taps: ${result.error.message || 'unknown error'}`);
    S.locStatus = tapStatusText(result); persist(); render();
  });
  input.click();
}

const ACTIONS = {
  locOn: () => locSetOn(true), locOff: () => locSetOn(false), locNow: () => locNow(), locImport: () => locImport(),
  ...music.actions,
  scan: () => scanQr(),
  showPass: () => { S.showPass = true; S.error = ''; render(); }, hidePass: () => { S.showPass = false; S.error = ''; render(); },
  logAll: () => { S.logAll = !S.logAll; render(); }, adv: () => { S.adv = !S.adv; render(); },
  receipt: () => {
    if(uploading || !S.cfg?.token || !S.pass)return toast('Wait for the transfer or unlock the phone.');
    scanReceipt((file,takenAt)=>uploadImages('receipt',[{file,takenAt,id:uuid()}]),()=>sendImage('receipt'));
  },
  photo: () => sendImage('photo'),
  unlockBio: () => unlockBio(), bioOn: () => enableBio(), bioOff: () => disableBio(),
  retryPhotos: flushBox,
  range: b => { S.range = b.dataset.range; render(); },
  tab: b => { S.tab = b.dataset.tab; render(); window.scrollTo(0, 0);
    if(S.tab==='finance')sync();
  },
  moreTx:()=>{txLimit+=40;$('#txHistory').innerHTML=historyView(finance())},
  filter: b => { S.filter = b.dataset.status; render(); },
  sync: b => sync({ manual: true }),
  addTx: () => addTxSheet(), editTx: b => addTxSheet(S.P.finance.transactions.find(t => t.id === b.dataset.id)),
  addApp: () => appSheet(), editApp: b => appSheet(S.P.career.applications.find(a => a.id === b.dataset.id)),
  pickStatus: b => { const f = b.closest('form'); f.status.value = b.dataset.status; b.parentElement.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); },
  lock: () => { verifiedSha=null;txQuery='';txLimit=40;music.stop(); localTickets=[]; queuedCount=0; photoStatus = ''; S.pass = null; S.P = null; S.error = ''; render(); },
  clearToken: async () => { if (!confirm('Remove the GitHub token from this phone? You will need to pair again to sync.')) return; S.cfg.token = ''; await kv.set('cfg', S.cfg); logLine(true, 'Token cleared from this phone'); render(); persist(); },
  forget: async () => { if (!confirm('Erase everything stored on this phone for Personal Hub? Your encrypted vault on GitHub is not touched.')) return; await kv.clear(); S.bio = null; S.locOn = false; music.stop(); localTickets=[]; queuedCount=0; photoStatus = ''; S.cfg = null; S.pass = null; S.P = null; S.meta = { lastSyncAt: null, lastOk: null, dirty: false, log: [], lastAccount: null }; render(); }
};
document.addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b && ACTIONS[b.dataset.act] && (!sheet.contains(b) || b.dataset.act === 'pickStatus')) ACTIONS[b.dataset.act](b); });
document.addEventListener('input', e => { if (e.target.id === 'careerSearch') { S.q = e.target.value; $('#careerList').innerHTML = careerList(); } });

// ───────────── app updates ─────────────
document.addEventListener('input',e=>{
  if(e.target.id!=='txSearch')return;
  txQuery=e.target.value;txLimit=40;
  $('#txHistory').innerHTML=historyView(finance());
});
export const APP_VERSION = '20';
async function applyUpdate() {
  await persistLoop;
  try { await (await navigator.serviceWorker?.getRegistration())?.update(); } catch { if(!navigator.onLine)return; }
  location.reload();
}
// Updates install themselves: at once on the lock screen, otherwise when you come back to the app after being away.
// A reload locks the vault, so it never happens while something is open, being typed, sending or playing.
// Each version is tried once, so a slow server cannot cause a reload loop; the bar stays as the fallback.
let hiddenAt = 0;
const AWAY = 2 * 60_000;
async function offerUpdate(version, away) {
  // Coming back to the app also starts a sync; let it and any local save finish first.
  for (let i = 0; S.syncing && i < 60; i++) await new Promise(r => setTimeout(r, 500));
  await persistLoop;
  const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement.value;
  const gateFilled = document.querySelector('#gateForm [name=pass]')?.value || document.querySelector('#gateForm [name=code]')?.value;
  const free = !S.pairing && !sheet.open && !document.querySelector('.scanner, .receipt-camera') && !typing && !gateFilled && !S.syncing && !S.meta.dirty && !uploading && Date.now() > sendingUntil && !music.playing();
  let tried = true;
  try { tried = sessionStorage.getItem('hub-update') === version; if (free && !tried && (!S.pass || away)) { sessionStorage.setItem('hub-update', version); return applyUpdate(); } } catch { /* no storage: just offer */ }
  if (document.querySelector('.update')) return;
  const bar = document.createElement('div');
  bar.className = 'update';
  bar.innerHTML = '<span>Update available</span><button type="button">Reload</button>';
  bar.querySelector('button').addEventListener('click', applyUpdate);
  document.body.append(bar);
}
async function checkForUpdate(away = false) {
  try {
    const response = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return;
    const version = String((await response.json()).version);
    if (Number(version)>Number(APP_VERSION)) await offerUpdate(version, away);
  } catch { /* offline */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
  checkForUpdate(hiddenAt > 0 && Date.now() - hiddenAt > AWAY);
});
setInterval(() => checkForUpdate(), 10 * 60_000);
checkForUpdate();

// ───────────── boot ─────────────
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  const installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches || ['localhost', '127.0.0.1'].includes(location.hostname);
  if (!installed) {
    history.replaceState(null, '', location.pathname);
    app.innerHTML = '<div class="gate"><img class="mark" src="icon.svg" alt=""><p class="muted">Add this page to your Home Screen to use it.</p></div>';
    return;
  }
  const pairing = parsePairing(location.hash);
  if (pairing) { S.pairing = pairing; history.replaceState(null, '', location.pathname + location.search); }
  const scannedPass = S.pairing?.pass || '';
  try {
    S.cfg = (await kv.get('cfg')) || null;
    S.meta = { ...S.meta, ...((await kv.get('meta')) || {}) };
    S.bio = (await kv.get('bio')) || null;
    S.locOn = (await kv.get('locOn')) === true;
    S.bioOk = await bio.isSupported();
  } catch (error) { S.error = error.message; }
  if (S.pairing && !S.cfg) S.cfg = null;
  if (S.pairing) S.pairing = { ...S.pairing, pass: '' };
  if (scannedPass && !S.cfg) { await connectWith(S.pairing, scannedPass); return; }
  render();
})();
