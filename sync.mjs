// iPhone side of the encrypted GitHub sync: pure record merge (identical to hub/core/github-sync.mjs),
// a GitHub Contents API client, and the pull-merge-push loop. Vanilla JS, no dependencies.
import { encryptVault, decryptVault, validateEnvelope, VaultError, toB64 } from './crypto.mjs';

export const VAULT_PATH = 'sync/hub-vault.enc.json';
export const PAYLOAD_VERSION = 1;
export const SECTIONS = { finance: ['accounts', 'transactions', 'budgets', 'rules', 'loans', 'watchlist', 'receiptActivity'], career: ['applications', 'events', 'profile', 'answerMemory', 'siteAccounts'] };
const TOMBSTONE_KEEP_MS = 365 * 24 * 3600 * 1000;
const REPO_RE = /^(?!\.{1,2}\/)(?!.*\/\.{1,2}$)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// ───────── merge (keep byte-for-byte equivalent with the PC implementation; tests fuzz both) ─────────
const stamp = value => { const t = Date.parse(value); return Number.isFinite(t) ? t : 0; };
const stable = value => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
const dataKey = data => { const { id: _i, updatedAt: _u, deletedAt: _d, ...rest } = data; return stable(rest); };

export function pickRecord(a, b) {
  if (!a) return b; if (!b) return a;
  const ta = stamp(a.updatedAt), tb = stamp(b.updatedAt);
  if (ta !== tb) return ta > tb ? a : b;
  if (Boolean(a.deletedAt) !== Boolean(b.deletedAt)) return a.deletedAt ? a : b;
  return stable(a) >= stable(b) ? a : b;
}
export function emptyPayload(deviceId = 'unknown') {
  const payload = { version: PAYLOAD_VERSION, deviceId, generatedAt: new Date().toISOString() };
  for (const [section, kinds] of Object.entries(SECTIONS)) payload[section] = Object.fromEntries(kinds.map(k => [k, []]));
  return payload;
}
export function pruneTombstones(payload, nowMs = Date.now()) {
  for (const section of Object.keys(SECTIONS)) for (const [kind, list] of Object.entries(payload[section] || {})) {
    payload[section][kind] = list.filter(r => !r.deletedAt || nowMs - stamp(r.deletedAt) < TOMBSTONE_KEEP_MS);
  }
  return payload;
}
export function mergePayloads(local, remote, { deviceId = 'unknown' } = {}) {
  const out = emptyPayload(deviceId), pulled = [], pushed = [], conflicts = [];
  const sections = new Set([...Object.keys(SECTIONS), ...[local, remote].flatMap(p => Object.keys(p || {}).filter(k => p[k] && typeof p[k] === 'object' && !Array.isArray(p[k])))]);
  for (const section of sections) {
    const kinds = new Set([...(SECTIONS[section] || []), ...Object.keys(local?.[section] || {}), ...Object.keys(remote?.[section] || {})]);
    out[section] ??= {};
    for (const kind of kinds) {
      const mine = new Map((local?.[section]?.[kind] || []).map(r => [r.id, r])), theirs = new Map((remote?.[section]?.[kind] || []).map(r => [r.id, r]));
      const merged = [];
      for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
        const a = mine.get(id), b = theirs.get(id), winner = pickRecord(a, b);
        merged.push(winner);
        const label = { section, kind, id };
        if (a && b && stable(a) !== stable(b) && !a.deletedAt && !b.deletedAt && dataKey(a) !== dataKey(b)) conflicts.push({ ...label, winner: winner === a ? 'this device' : 'other device' });
        if (!a || stable(a) !== stable(winner)) pulled.push(label);
        if (!b || stable(b) !== stable(winner)) pushed.push(label);
      }
      merged.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      out[section][kind] = merged;
    }
  }
  return { payload: pruneTombstones(out), pulled, pushed, conflicts };
}
export const contentKey = payload => stable(Object.fromEntries(Object.entries(payload).filter(([k]) => !['generatedAt', 'deviceId'].includes(k))));

// ───────── GitHub Contents API ─────────
export class SyncError extends Error {
  constructor(code, message, status) { super(message); this.name = 'SyncError'; this.code = code; this.status = status; }
}
const utf8 = { enc: s => new TextEncoder().encode(s), dec: b => new TextDecoder().decode(b) };
function b64ToText(b64) {
  const s = atob(String(b64).replace(/\s+/g, '')), bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return utf8.dec(bytes);
}

function strictEnvelope(e){
  validateEnvelope(e)
  if(typeof e.deviceId!=='string'||!/^(?:unknown|(?:ios|pc)(?:-[a-f0-9]{1,8})?)$/.test(e.deviceId)||
        typeof e.updatedAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(e.updatedAt)||!Number.isFinite(Date.parse(e.updatedAt))||Object.keys(e).some(k=>!['version','alg','kdf','iter','salt','iv','ciphertext','updatedAt','deviceId'].includes(k)))throw new Error('Unexpected metadata')
}
async function privateDestination(repo,token,base,fetchImpl){
  if(base!=='https://api.github.com'||repo.toLowerCase()!=='ducle1218/storage'||!token)throw new SyncError('private-required','Unapproved destination.')
  const response=await fetchImpl(base+'/repos/'+repo,{headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json'},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000)})
  const info=response.status===200?await response.json():null
  if(info?.id!==1482999825||info.private!==true||info.visibility!=='private'||info.full_name?.toLowerCase()!==repo.toLowerCase())throw new SyncError('private-required','Cannot verify the private storage repository. Upload paused.')
}
export function createGitHubClient({ repo, token, branch, path = VAULT_PATH, fetchImpl = (...a) => fetch(...a), base = 'https://api.github.com' }) {
  if (!REPO_RE.test(String(repo || ''))) throw new SyncError('bad-repo', 'Repository must look like owner/name');
  if (!token) throw new SyncError('no-token', 'No GitHub token on this phone');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if(base!=='https://api.github.com'||path!==VAULT_PATH)throw new SyncError('bad-host','Unapproved destination.')
  const filePath = path.split('/').map(encodeURIComponent).join('/');
  const contentsUrl = withRef => `${base}/repos/${repo}/contents/${filePath}${withRef && branch ? `?ref=${encodeURIComponent(branch)}` : ''}`;
  async function call(url, init = {}) {
    try { return await fetchImpl(url, { signal:AbortSignal.timeout(45000), ...init, headers: { ...headers, ...(init.headers || {}) }, redirect:'error', cache: 'no-store' }); }
    catch { throw new SyncError('network', 'No connection to GitHub. Your edits are saved and will sync when you are back online.'); }
  }
  async function fail(response, doing) {
    const detail = await response.json().then(j => j.message, () => '');
    if (response.status === 401) throw new SyncError('auth', 'GitHub rejected the token (expired or revoked). Make a new one and pair again.', 401);
    if (response.status === 403) throw new SyncError('forbidden', `GitHub refused ${doing}: ${detail || 'token lacks Contents access, or rate limit'}`, 403);
    throw new SyncError('github', `GitHub ${doing} failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`, response.status);
  }
  return {
    async getFile(knownSha) {
      const response = await call(contentsUrl(true));
      if (response.status === 404) {
        const repoCheck = await call(`${base}/repos/${repo}`);
        if (repoCheck.status === 404) throw new SyncError('no-repo', 'Repository not found, or the token cannot access it', 404);
        if (!repoCheck.ok) await fail(repoCheck, 'reading the repository');
        return null;
      }
      if (!response.ok) await fail(response, 'reading the vault');
      const meta = await response.json();
      if (Array.isArray(meta) || meta.type !== 'file') throw new SyncError('github', 'Vault path is not a file');
      if(knownSha && meta.sha===knownSha)return {sha:meta.sha,unchanged:true};
      let text;
      if (meta.encoding === 'base64' && meta.content) text = b64ToText(meta.content);
      else {
        const raw = await call(contentsUrl(true), { headers: { Accept: 'application/vnd.github.raw+json' } });
        if (!raw.ok) await fail(raw, 'downloading the vault');
        text = await raw.text();
      }
      return { sha: meta.sha, text };
    },
    async putFile(text, sha, message) {
      let parsed; try { parsed = JSON.parse(text); strictEnvelope(parsed); } catch { throw new SyncError('plaintext-blocked', 'Refusing to upload data that is not an encrypted vault envelope'); }
      await privateDestination(repo,token,base,fetchImpl);
      const response = await call(contentsUrl(false), { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message:'Encrypted vault sync', content: toB64(utf8.enc(JSON.stringify(parsed))), ...(sha ? { sha } : {}), ...(branch ? { branch } : {}) }) });
      if (response.status === 409 || response.status === 422) throw new SyncError('conflict', 'The vault changed on GitHub while syncing', response.status);
      if (!response.ok) await fail(response, 'uploading the vault');
      return { sha: (await response.json()).content?.sha };
    }
  };
}

/**
 * Pull → decrypt → merge → push. `local` is the phone's current payload (with tombstones).
 * Returns { payload, pushed, pulled, conflicts, notes, sha }. Never uploads if the remote cannot be decrypted.
 * allowCreate=false refuses to create a brand-new vault (prevents a typo'd passphrase becoming the vault's key).
 */
export async function syncVault({ local, passphrase, client, deviceId, allowCreate = true, now = () => new Date().toISOString(), onPull, knownSha }) {
  const notes = [];
  let current = local;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const file = await client.getFile(attempt===1?knownSha:null);
    if(file?.unchanged && knownSha && file.sha===knownSha)
      return {payload:local,unchanged:true,sha:file.sha,pushed:false,pulled:0,pushedCount:0,conflicts:[],notes};
    let remote = null;
    if (file) {
      let envelope; try { envelope = JSON.parse(file.text); } catch { throw new SyncError('bad-vault', 'The vault file on GitHub is not valid JSON; not overwriting it'); }
      try { remote = await decryptVault(envelope, passphrase); }
      catch (error) { if (error instanceof VaultError) throw new SyncError(error.code, `${error.message}. Nothing was changed on GitHub.`); throw error; }
      if (remote?.version !== PAYLOAD_VERSION) throw new SyncError('unsupported', 'The vault was written by a newer version of Personal Hub');
    } else if (!allowCreate) throw new SyncError('no-vault', 'No vault found in the repo yet. In Personal Hub on your PC, open Settings → Phone Sync and press Sync now first.');
    const result = mergePayloads(current, remote, { deviceId });
    current = result.payload;
    // A phone with pending edits can still receive PC changes if its upload fails.
    if (remote && result.pulled.length && onPull) await onPull(current);
    if (remote && contentKey(current) === contentKey(remote)) return { payload: current, pushed: false, pulled: result.pulled.length, pushedCount: 0, conflicts: result.conflicts, notes, sha: file.sha };
    const envelope = await encryptVault(current, passphrase, { deviceId, updatedAt: now() });
    try {
      const put = await client.putFile(JSON.stringify(envelope, null, 2), file?.sha, `Personal Hub sync from ${deviceId}`);
      return { payload: current, pushed: true, pulled: result.pulled.length, pushedCount: result.pushed.length, conflicts: result.conflicts, notes, sha: put.sha };
    } catch (error) {
      if (error.code === 'conflict' && attempt < 4) { notes.push('GitHub reported a conflict (409); pulled again and merged.'); continue; }
      throw error;
    }
  }
  throw new SyncError('conflict', 'Could not settle a conflict after several tries. Try again.');
}

// ───────── photos for the PC ─────────
// Each upload gets its own branch with a single parentless commit, so deleting the branch leaves no history.
export async function sendToInbox({ repo, token, kind, envelope, id = crypto.randomUUID(), fetchImpl = (...a) => fetch(...a), base = 'https://api.github.com', checkpoint, saveProgress }) {
  if (!REPO_RE.test(String(repo || ''))) throw new SyncError('bad-repo', 'Repository must look like owner/name');
  try { strictEnvelope(envelope); } catch { throw new SyncError('plaintext-blocked', 'Refusing to upload a photo that is not encrypted'); }
  if(!['photo','receipt','loc'].includes(kind)||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))throw new SyncError('bad-inbox','Invalid inbox identifier.')
  await privateDestination(repo,token,base,fetchImpl)
  const post = async (route, body) => {
    let response;
    try { response = await fetchImpl(`${base}/repos/${repo}/git/${route}`, { method: 'POST', signal:AbortSignal.timeout(route==='blobs' && kind==='video'?600000:60000), redirect:'error', cache: 'no-store', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new SyncError('network', 'No connection to GitHub'); }
    if (!response.ok) throw new SyncError('github', `GitHub refused the photo (HTTP ${response.status})`, response.status);
    return response.json();
  };
  // A pending envelope is immutable. Reuse only its own verified blob ID.
  const resume = checkpoint?.iv===envelope.iv && checkpoint?.repo===repo &&
    checkpoint?.id===id && /^[a-f0-9]{40}$/.test(checkpoint.sha);
  const upload = async () => {
    const blob = await post('blobs', { content: JSON.stringify(envelope), encoding: 'utf-8' });
    await saveProgress?.({repo,id,iv:envelope.iv,sha:blob.sha});
    return blob;
  };
  const makeTree = blob => post('trees', { tree: [{ path: 'item.enc.json', mode: '100644', type: 'blob', sha: blob.sha }] });
  let tree;
  try { tree=await makeTree(resume ? checkpoint : await upload()); }
  catch(error){
    if(!resume || ![404,422].includes(error.status))throw error;
    tree=await makeTree(await upload());
  }
  const commit = await post('commits', { message: 'inbox', tree: tree.sha, parents: [] });
  const ref = 'refs/heads/inbox/'+kind+'-'+id;
  let sent;
  try { sent = await post('refs', {ref, sha:commit.sha}); }
  catch(error){
    // A lost response may leave our UUID in the inbox. Verify the exact encrypted blob.
    if(error.status!==422)throw error;
    const get=async route=>{
      const response=await fetchImpl(base+'/repos/'+repo+'/git/'+route,{signal:AbortSignal.timeout(20000),redirect:'error',cache:'no-store',headers:{Authorization:'Bearer '+token}});
      if(!response.ok)throw error;
      return response.json();
    };
    const prior=await get('ref/'+ref.slice(5));
    const existing=await get('commits/'+prior.object.sha);
    if(existing.tree.sha!==tree.sha)throw error;
    return;
  }
  if (kind!=='loc' && (sent?.ref!==ref || sent?.object?.sha!==commit.sha))
    throw new SyncError('unconfirmed','Inbox delivery unconfirmed. The phone will retry.');
}

// ───────── record helpers used by the UI ─────────
export const uuid = () => crypto.randomUUID();
export function upsert(payload, section, kind, record, nowIso = new Date().toISOString()) {
  const list = payload[section][kind], at = list.findIndex(r => r.id === record.id);
  const next = { ...(at >= 0 ? list[at] : {}), ...record, updatedAt: nowIso, deletedAt: null };
  if (at >= 0) list[at] = next; else list.push(next);
  return next;
}
export function remove(payload, section, kind, id, nowIso = new Date().toISOString()) {
  const list = payload[section][kind], at = list.findIndex(r => r.id === id);
  if (at >= 0) list[at] = { id, updatedAt: nowIso, deletedAt: nowIso };
}
export const live = list => (list || []).filter(r => !r.deletedAt);
