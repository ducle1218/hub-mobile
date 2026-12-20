// Turns OCR words from a receipt photo into fields, and finds the bank transaction it belongs to. Pure functions.
export const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' '));

/** Rebuild printed rows: OCR often returns an item name and its price as separate lines.
    Windows reports word boxes already straightened (its TextAngle is for drawing them back on the photo). */
export function rowsFromWords(words) {
  if (!words?.length) return [];
  const placed = words.map(w => ({t: w.t, h: w.h, x: w.x + w.w / 2, y: w.y + w.h / 2})).sort((p, q) => p.y - q.y);
  const heights = placed.map(w => w.h).sort((p, q) => p - q), tall = heights[heights.length >> 1] || 10, rows = [];
  for (const word of placed) {
    const row = rows.at(-1);
    if (row && Math.abs(word.y - row.y) < tall * .6) { row.words.push(word); row.y += (word.y - row.y) / row.words.length; }
    else rows.push({y: word.y, words: [word]});
  }
  return rows.map(r => r.words.sort((p, q) => p.x - q.x).map(w => w.t).join(' '));
}
const MONEY = /(-\s?)?\$?\s?(\d{1,3}(?:,\d{3})+|\d+)\s?[.,]\s?(\d{2})(?![\d/]|[.,]\d)(\s?-)?/g;
const amounts = line => [...String(line).matchAll(MONEY)].map(m => (Number(m[2].replace(/,/g, '')) * 100 + Number(m[3])) * (m[1] || m[4] ? -1 : 1));
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function findDate(rows, today) {
  const latest = new Date(Date.parse(today) + 2 * 864e5).toISOString().slice(0, 10), earliest = (Number(today.slice(0, 4)) - 3) + today.slice(4);
  const make = (y, m, d) => {
    const year = Number(y) < 100 ? 2000 + Number(y) : Number(y), iso = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const time = Date.parse(iso + 'T00:00:00Z');
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso && iso <= latest && iso >= earliest ? iso : null;
  };
  for (const line of rows) {
    let m;
    if ((m = /\b(20\d\d)-(\d{1,2})-(\d{1,2})\b/.exec(line))) { const iso = make(m[1], m[2], m[3]); if (iso) return iso; }
    if ((m = /\b(\d{1,2})\s?[/-]\s?(\d{1,2})\s?[/-]\s?(20\d\d|\d\d)\b/.exec(line))) { const iso = make(m[3], m[1], m[2]); if (iso) return iso; }
    if ((m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+'?(20\d\d|\d\d)\b/i.exec(line))) { const iso = make(m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, m[2]); if (iso) return iso; }
  }
  return null;
}

const NOT_TOTAL = /sub\s*-?\s*tota|tota[l1]\s*(savings|saved|items?|number|discounts?|tax)|(savings|items?|tax)\s*tota/i;
function findTotal(rows) {
  const strong = [], plain = [];
  rows.forEach((line, i) => {
    if (NOT_TOTAL.test(line)) return;
    const rank = /grand\s*tota|amount\s*(due|paid|charged)|balance\s*due/i.test(line) ? strong : /\btota[l1i]\b/i.test(line) ? plain : null;
    if (!rank) return;
    const found = amounts(line).length ? amounts(line) : amounts(rows[i + 1] || '');
    if (found.length && found.at(-1) > 0) rank.push(found.at(-1));
  });
  // The largest wins: on a restaurant slip the total with tip is what the card was charged.
  const named = [...strong, ...plain];
  if (named.length) return {cents: Math.max(...named), sure: true};
  const all = rows.filter(l => !/cash|change|tender|points|balance/i.test(l)).flatMap(amounts).filter(v => v > 0);
  return {cents: all.length ? Math.max(...all) : null, sure: false};
}

const title = s => s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s\-/&(.])([a-z])/g, (m, a, b) => a + b.toUpperCase()) : s;

function findAddress(rows) {
  const out = {street: '', city: '', state: '', zip: ''};
  const streetLike = /^\d{1,6}\s+[A-Za-z0-9.' -]*[A-Za-z]{2}[A-Za-z0-9.' #-]*$/;
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].trim(), m = /^(.*?)[\s,.]+([A-Z]{2})[\s,.]+(\d{5})(?:-\d{4})?\b/.exec(line) || /^([A-Za-z .'-]{3,}),\s*([A-Z]{2})$/.exec(line);
    if (!m || !STATES.has(m[2])) continue;
    const parts = m[1].split(',').map(s => s.trim()).filter(Boolean);
    out.city = title(parts.pop() || ''); out.state = m[2]; out.zip = m[3] || '';
    const street = parts.join(', ') || [rows[i - 1], rows[i - 2]].map(s => String(s || '').trim()).find(s => streetLike.test(s)) || '';
    if (streetLike.test(out.city) && !street) { out.street = title(out.city); out.city = ''; }
    else out.street = title(street);
    break;
  }
  return out;
}

const NOT_ITEM = /tota[l1]|\btax\b|\btip\b|gratuity|\bcash\b|change|visa|master\s*card|amex|discover|debit|credit|tender|balance|payment|amount|auth|approv|\bcard\b|savings|you saved|points|rewards/i;
function findItems(rows) {
  const end = rows.findIndex(l => /sub\s*-?\s*tota|\btota[l1]\b|amount due|balance due/i.test(l));
  const out = [], above = end < 0 ? rows : rows.slice(0, end);
  for (let i = 0; i < above.length; i++) {
    const line = above[i];
    if (NOT_ITEM.test(line)) continue;
    const m = /^(.*?)\s+(-?\s?\$?\s?\d{1,4}\s?[.,]\s?\d{2}\s?-?)(?:\s+[A-Z]{1,2})?$/.exec(line.trim());
    if (!m) continue;
    let name = m[1].replace(/^[\d#*\s]{3,}/, '').replace(/\s*(@|\$)\s*$/, '').trim();
    // Some stores print the name on its own line, above the product code and price.
    const before = String(above[i - 1] || '').trim();
    if (!/[A-Za-z]{2}/.test(name) && /\d{6,}/.test(m[1]) && !amounts(before).length && !NOT_ITEM.test(before)) name = before;
    const cents = amounts(m[2])[0];
    if (cents != null && (name.match(/[A-Za-z]/g) || []).length >= 2) out.push({name: title(name).slice(0, 80), cents});
  }
  return out.slice(0, 60);
}

function findMerchant(rows) {
  const skip = /receipt|welcome|thank|order|invoice|store\s*#|cashier|server|table|www\.|\.com|^tel|phone/i;
  const line = rows.slice(0, 6).find(l => (l.match(/[A-Za-z]/g) || []).length >= 3 && !skip.test(l) && !/^\d/.test(l.trim()) && !amounts(l).length);
  return line ? title(line.replace(/[^A-Za-z0-9&'.\- ]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 60) : '';
}

export function parseReceipt(rows, today = new Date().toISOString().slice(0, 10)) {
  const total = findTotal(rows);
  return {merchant: findMerchant(rows), date: findDate(rows, today), totalCents: total.cents, totalSure: total.sure, ...findAddress(rows), items: findItems(rows)};
}

const tokens = s => new Set(String(s || '').toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(t => t.length > 2 && !['visa', 'dda', 'pur', 'purchase', 'the', 'and', 'llc', 'inc'].includes(t)));
const dayGap = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 864e5);

/** Rank spending transactions for a receipt. `exact` means the amount matches to the cent near the receipt date. */
export function matchReceipt(receipt, transactions) {
  const total = receipt.totalCents, words = tokens(receipt.merchant), out = [];
  if (!(total > 0)) return out;
  for (const t of transactions) {
    if (!(t.amount_cents < 0)) continue;
    const paid = -t.amount_cents, gap = receipt.date ? dayGap(receipt.date, t.posted_date) : 0;
    const name = String(t.merchant).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const shared = [...words].filter(w => name.includes(w)).length;
    // Banks post a few days after the purchase, rarely before it.
    if (paid === total && gap >= -1 && gap <= 7) out.push({id: t.id, exact: true, score: 100 - Math.abs(gap) * 5 + shared * 20});
    else if (gap===0 && receipt.date && /zelle|send money/i.test(t.merchant)) {
      const split = Math.round(total/paid);
      const error = Math.abs(total-paid*split)/total;
      const minutes = Math.abs(Date.parse(receipt.takenAt)-Date.parse(String(t.notes||'').replace(/^TD payment confirmed /,'')))/60000;
      const timed = minutes <= 120;
      if (split>=2 && split<=12 && error<=0.09)
        out.push({id:t.id,exact:false,split,timed,score:(timed?75:45)-Math.round(100*error)});
    }
    else if (receipt.date && shared && paid > total && paid <= total * 1.3 && gap >= -1 && gap <= 5) out.push({id: t.id, exact: false, score: 30 - Math.abs(gap) * 3 + shared * 10});
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 6);
}
