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
