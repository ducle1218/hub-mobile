// Location points for the PC. Pure helpers plus one geolocation call. Nothing here talks to the network.
export const MAX_BATCH = 200, MAX_QUEUE = 400;

const num = v => (v === '' || v === null || v === undefined ? NaN : Number(v));

/** One line per Apple Pay tap, written by the Shortcut: time|lat|lon|accuracy|amount|merchant (merchant last, may contain |). */
export function parseTapLines(text) {
  const points = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const [time, lat, lon, acc, amount, ...rest] = line.split('|');
    const t = Date.parse(String(time || '').trim()), la = num(lat), lo = num(lon);
    if (!Number.isFinite(t) || !Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) continue;
    const point = { t, lat: la, lon: lo, acc: Number.isFinite(num(acc)) && num(acc) >= 0 ? num(acc) : 50, src: 'tap' };
    const dollars = num(String(amount ?? '').replace(/[$,]/g, ''));
    if (Number.isFinite(dollars)) point.amountCents = Math.round(Math.abs(dollars) * 100);
    const merchant = rest.join('|').trim();
    if (merchant) point.merchant = merchant.slice(0, 80);
    points.push(point);
  }
  return points;
}

export const buildPayload = points => ({ kind: 'loc', points: points.slice(0, MAX_BATCH) });

/** Adds points to the queue (newest kept when it is full) without duplicating a point already queued. */
export function enqueue(queue, points) {
  const seen = new Set(queue.map(p => `${p.t}:${p.src}`));
  const merged = [...queue, ...points.filter(p => !seen.has(`${p.t}:${p.src}`))];
  return merged.slice(-MAX_QUEUE);
}

export function captureNow(src) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This phone cannot share location here'));
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ t: Date.now(), lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy ?? 50, src }),
      err => reject(new Error(err.code === 1 ? 'Location permission was denied. Allow it in iPhone Settings.' : 'Could not get a location fix')),
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 });
  });
}

// ───────── queue + tap import (serialized so two callers can never overwrite each other's points) ─────────
const TAP_KEEP = 500;
/** kv: {get,set,del}. send(payload) encrypts and posts one batch (throws on failure). canSend() says whether sending is allowed now.
 *  log(ok, message) writes one line of the phone's sync log. Every read-modify-write of the queue runs inside one lock. */
export function createLocationQueue({ kv, send, canSend = () => true, log = () => {} }) {
  let chain = Promise.resolve(), flushing = null;
  const locked = fn => { const run = chain.then(fn, fn); chain = run.then(() => {}, () => {}); return run; };
  const read = async () => (await kv.get('locq')) || [];
  const add = points => locked(async () => { await kv.set('locq', enqueue(await read(), points)); });
  const clear = () => locked(async () => { await kv.del('locq'); });

  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      const result = { taps: 0, other: 0, error: null };
      try {
        for (;;) {
          const batch = (await locked(read)).slice(0, MAX_BATCH);
          if (!batch.length || !canSend()) break;
          await send(buildPayload(batch));
          const gone = p => batch.some(b => b.t === p.t && b.src === p.src);
          const taps = batch.filter(p => p.src === 'tap'), other = batch.length - taps.length;
          await locked(async () => {
            await kv.set('locq', (await read()).filter(p => !gone(p)));
            if (taps.length) await kv.set('locTapsSent', [...new Set([...((await kv.get('locTapsSent')) || []), ...taps.map(p => p.t)])].slice(-TAP_KEEP));
          });
          result.taps += taps.length; result.other += other;
          if (taps.length) log(true, `Sent ${taps.length} Apple Pay tap${taps.length === 1 ? '' : 's'} to PC`);
          if (other) log(true, `Sent ${other} app-open location point${other === 1 ? '' : 's'} to PC`);
        }
      } catch (error) { result.error = error; }
      finally { flushing = null; }
      return result;
    })();
    return flushing;
  }

  /** Read a Shortcut tap file. A tap counts as done only after a send succeeds; the old "newest tap time" filter is gone,
   *  so importing the same file again simply sends it again (the PC ignores exact duplicates). */
  async function importTaps(text) {
    const lines = String(text || '').split(/\r?\n/).filter(l => l.trim()).length;
    const points = parseTapLines(text);
    if (!points.length) return { status: 'unreadable', lines, count: 0 };
    const before = new Set((await kv.get('locTapsSent')) || []);
    const alreadySent = points.every(p => before.has(p.t));
    await add(points);
    const r = await flush();
    const stillQueued = (await locked(read)).some(q => q.src === 'tap' && points.some(p => p.t === q.t));
    return { status: stillQueued || r.error ? 'queued' : alreadySent ? 'resent' : 'sent', count: points.length, lines, error: r.error };
  }
  return { add, clear, flush, importTaps, size: async () => (await locked(read)).length };
}

export function tapStatusText(r) {
  const n = r.count, s = n === 1 ? '' : 's';
  if (r.status === 'unreadable') return `No readable tap lines in that file (${r.lines} line${r.lines === 1 ? '' : 's'} checked). Each line needs time|latitude|longitude|accuracy|amount|merchant, with a time like 2026-12-22T18:59:45-05:00.`;
  if (r.status === 'sent') return `${n} Apple Pay tap${s} sent to your PC.`;
  if (r.status === 'resent') return `Those ${n} tap${s} were already sent earlier. Sent again; your PC ignores duplicates.`;
  return `${n} tap${s} saved on this phone. They will send when the phone is online and unlocked.`;
}
