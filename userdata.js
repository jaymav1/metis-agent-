// Per-user records for the admin export: Telegram username (refreshed on every export), activity by month (UTC), and an admin note.
// Stored in a small JSON file next to the wallet database (put it on the same Railway Volume). Never holds keys.
import fs from 'fs';

const monthOf = (d) => d.toISOString().slice(0, 7); // YYYY-MM in UTC, which is what Metis reviews use
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

export function createUserData({ file, explorer, fetchImpl = fetch, now = () => new Date() }) {
  const api = (explorer || 'https://andromeda-explorer.metis.io/api/v2').replace(/\/$/, '');
  let meta = {};
  try {
    if (fs.existsSync(file)) meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error('user records unreadable, keeping a copy and starting empty:', e.message);
    try { fs.copyFileSync(file, file + '.corrupt'); } catch { /* ignore */ }
    meta = {};
  }
  meta._since ||= now().toISOString().slice(0, 10); // bot-side activity is only recorded from this date
  let timer = null;
  const save = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { fs.writeFileSync(file + '.tmp', JSON.stringify(meta)); fs.renameSync(file + '.tmp', file); } catch (e) { console.error('user records save failed:', e.message); }
    }, 3000);
  };
  const rec = (uid) => (meta[uid] ||= { username: '', note: '', months: [], chain: {} });

  // Called on every incoming Telegram update: keeps the latest username and marks the user active this month.
  function touch(from) {
    const r = rec(from.id);
    r.username = from.username ? '@' + from.username : '';
    r.last_seen = now().toISOString().slice(0, 10);
    const m = monthOf(now());
    if (!r.months.includes(m)) r.months.push(m);
    save();
  }

  function setNote(uid, text) { const r = rec(uid); r.note = text || ''; save(); }

  // Asks Telegram for each user's current username. If a user cannot be reached, the last known one is kept.
  async function refreshUsernames(ids, getChat, delayMs = 60) {
    let ok = 0, failed = 0;
    for (const id of ids) {
      try {
        const c = await getChat(id);
        const r = rec(id);
        r.username = c.username ? '@' + c.username : '';
        r.username_checked = now().toISOString().slice(0, 10);
        ok++;
      } catch { failed++; }
      await sleep(delayMs);
    }
    save();
    return { ok, failed };
  }

  // Counts the transactions each wallet itself sent, per month (UTC), from the explorer API. Keeps old data if the explorer fails.
  async function chainMonths(addr) {
    const counts = {}; let qs = '';
    for (let page = 0; page < 10; page++) {
      const r = await fetchImpl(`${api}/addresses/${addr}/transactions${qs}`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('explorer HTTP ' + r.status);
      const d = await r.json();
      for (const t of d.items || []) {
        if (String(t.from?.hash || '').toLowerCase() !== addr.toLowerCase() || !t.timestamp) continue; // only what the wallet sent
        const m = String(t.timestamp).slice(0, 7);
        counts[m] = (counts[m] || 0) + 1;
      }
      if (!d.next_page_params) break;
      qs = '?' + new URLSearchParams(Object.entries(d.next_page_params).map(([k, v]) => [k, String(v)])).toString();
    }
    return counts;
  }

  async function refreshChain(wallets, delayMs = 150) { // wallets: Map(uid -> address)
    let ok = 0, failed = 0;
    for (const [uid, addr] of wallets) {
      try { const r = rec(uid); r.chain = await chainMonths(addr); r.chain_checked = now().toISOString(); ok++; } catch (e) { failed++; console.error('explorer lookup failed for', uid, e.message); }
      await sleep(delayMs);
    }
    save();
    return { ok, failed };
  }

  const monthsFor = (r) => [...new Set([...(r.months || []), ...Object.keys(r.chain || {})])].sort();

  // Returns { all: csvText, months: { '2026-11': csvText, ... } } or only the requested month.
  function buildCsvs(wallets, onlyMonth, types = new Map()) { // types: Map(uid -> 'linked' | 'bot')
    const header = 'telegram_id,wallet_address,wallet_type,username,note,first_active_month,last_active_month,months_active,txs_sent_by_month';
    const line = (uid, addr) => {
      const r = rec(uid), ms = monthsFor(r);
      const txs = Object.entries(r.chain || {}).sort().map(([m, n]) => `${m}:${n}`).join('|');
      return [uid, addr, types.get(uid) || '', r.username, r.note, ms[0] || '', ms[ms.length - 1] || '', ms.join('|'), txs].map(csvCell).join(',');
    };
    const entries = [...wallets.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
    const monthSet = new Set();
    for (const [uid] of entries) monthsFor(rec(uid)).forEach((m) => monthSet.add(m));
    const months = {};
    for (const m of [...monthSet].sort()) {
      if (onlyMonth && m !== onlyMonth) continue;
      months[m] = [header, ...entries.filter(([uid]) => monthsFor(rec(uid)).includes(m)).map(([uid, addr]) => line(uid, addr))].join('\n') + '\n';
    }
    if (onlyMonth && !months[onlyMonth]) months[onlyMonth] = header + '\n'; // asked month has no active users: send an empty file with headers
    const all = onlyMonth ? null : [header, ...entries.map(([uid, addr]) => line(uid, addr))].join('\n') + '\n';
    return { all, months, since: meta._since };
  }

  return { touch, setNote, refreshUsernames, refreshChain, buildCsvs, _meta: () => meta };
}
