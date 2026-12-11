// Wallet connect for the Telegram bot. The user's own wallet (MetaMask, Trust Wallet, ...) signs in its in-app browser.
// The bot never sees a private key: it only gets (1) a signed message proving who owns an address, (2) a signed payment permit.
//   link  : personal_sign over a message that contains the Telegram id and a one-time code -> stored in links.json
//   sign  : eth_signTypedData_v4 of the Permit2 payment (plus an optional one-time approve(PERMIT2) the wallet sends itself)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { env, rpc, ERC20 } from './lib.js';
import { PERMIT2 } from './x402.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const lc = (x) => String(x).toLowerCase();
const json = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

// ---- persistent store of telegram id -> linked address ----
export function createLinks(file) {
  let m = {};
  try { m = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}; } catch (e) { throw new Error('links file unreadable: ' + file); }
  const save = () => { fs.writeFileSync(file + '.tmp', JSON.stringify(m)); fs.renameSync(file + '.tmp', file); };
  const byAddr = (a) => Object.keys(m).find((u) => lc(m[u].address) === lc(a));
  return {
    get: (uid) => m[String(uid)]?.address,
    set: (uid, address) => { m[String(uid)] = { address: ethers.getAddress(address), at: new Date().toISOString() }; save(); },
    remove: (uid) => { const had = !!m[String(uid)]; delete m[String(uid)]; if (had) save(); return had; },
    uidFor: (a) => byAddr(a),
    entries: () => Object.entries(m).map(([uid, v]) => [uid, v.address, v.at]),
    size: () => Object.keys(m).length,
  };
}

export const linkMessage = (uid, code) =>
  `Link this wallet to Metis Due Diligence bot.\nTelegram ID: ${uid}\nCode: ${code}\n\nThis only proves you own this wallet. It does not move any funds or give the bot access to them.`;

export function deepLinks(url) {
  const bare = url.replace(/^https?:\/\//, '');
  return { metamask: 'https://metamask.app.link/dapp/' + bare, trust: 'https://link.trustwallet.com/open_url?coin_id=60&url=' + encodeURIComponent(url) };
}

export function createConnect({ publicUrl, port, links, isBlocked = () => null, ttlMs = 600000 }) {
  const base = String(publicUrl || '').replace(/\/$/, '');
  const reqs = new Map(); // id -> request
  const token = new ethers.Contract(env.TOKEN, ERC20, rpc);
  const sweep = () => { for (const [id, r] of reqs) if (r.expires < Date.now()) { reqs.delete(id); r.reject(new Error('The wallet page was not completed in time. Send the command again.')); } };
  setInterval(sweep, 30000).unref();

  const open = (kind, uid, data) => {
    const id = crypto.randomBytes(16).toString('hex');
    let resolve, reject; const done = new Promise((a, b) => { resolve = a; reject = b; });
    done.catch(() => {}); // a never-awaited request must not crash the bot
    reqs.set(id, { kind, uid: String(uid), data, expires: Date.now() + ttlMs, tries: 0, resolve, reject });
    return { url: `${base}/c/${id}`, done, cancel: () => { const r = reqs.get(id); if (r) { reqs.delete(id); r.reject(new Error('cancelled')); } } };
  };

  // Ask the user to prove they own a wallet. Resolves { address } once verified and stored.
  const requestLink = (uid) => {
    const code = crypto.randomBytes(6).toString('hex');
    return open('link', uid, { code, message: linkMessage(uid, code) });
  };
  // Ask the linked wallet to sign a payment permit. Resolves the signature (already checked to recover to `address`).
  const requestSign = (uid, { address, typed, needApproval, amount, summary }) =>
    open('sign', uid, { address: ethers.getAddress(address), typed, needApproval, amount: BigInt(amount), summary });

  // Ask the linked wallet to SEND transactions itself (the user pays the gas): txs = [{ label, to, data, value }]. Resolves the tx hashes once they are confirmed on-chain.
  const requestTx = (uid, { address, txs, summary }) => open('tx', uid, { address: ethers.getAddress(address), txs, summary });

  const view = (r) => {
    if (r.kind === 'link') return { kind: 'link', message: r.data.message, chainId: 1088 };
    if (r.kind === 'tx') return { kind: 'tx', chainId: 1088, address: r.data.address, summary: r.data.summary,
      txs: r.data.txs.map((t) => ({ label: t.label, to: t.to, data: t.data || '0x', value: '0x' + BigInt(t.value || 0).toString(16) })) };
    const t = r.data.typed;
    const typedData = {
      types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...t.types },
      primaryType: 'PermitWitnessTransferFrom', domain: t.domain, message: t.value,
    };
    return { kind: 'sign', chainId: 1088, address: r.data.address, summary: r.data.summary, needApproval: r.data.needApproval, token: env.TOKEN, permit2: PERMIT2, typedData: JSON.parse(json(typedData)) };
  };

  async function submit(r, body) {
    if (r.kind === 'link') {
      const address = ethers.getAddress(String(body.address || ''));
      const sig = String(body.signature || '');
      if (lc(ethers.verifyMessage(r.data.message, sig)) !== lc(address)) throw new Error('Signature does not match this wallet. Try again.');
      if ((await rpc.getCode(address)) !== '0x') throw new Error('Smart-contract wallets are not supported yet. Use a normal MetaMask or Trust Wallet account.');
      const blocked = isBlocked(address); if (blocked) throw new Error(blocked);
      const other = links.uidFor(address); if (other && other !== r.uid) throw new Error('This wallet is already linked to another Telegram account.');
      links.set(r.uid, address);
      return { address };
    }
    if (r.kind === 'tx') {
      const txs = r.data.txs, hashes = Array.isArray(body.hashes) ? body.hashes.map(String) : [];
      if (hashes.length !== txs.length) throw new Error('Not all transactions were sent.');
      for (let i = 0; i < txs.length; i++) {
        if (!/^0x[0-9a-fA-F]{64}$/.test(hashes[i])) throw new Error('Bad transaction hash.');
        const [rc, tx] = await Promise.all([rpc.getTransactionReceipt(hashes[i]), rpc.getTransaction(hashes[i])]);
        if (!rc || !tx) throw new Error(`Transaction ${i + 1} is not confirmed yet. Wait a few seconds and press the button again.`);
        if (rc.status !== 1) throw new Error(`Transaction ${i + 1} failed on-chain.`);
        if (lc(tx.from) !== lc(r.data.address) || lc(tx.to) !== lc(txs[i].to) || lc(tx.data) !== lc(txs[i].data || '0x') || BigInt(tx.value) !== BigInt(txs[i].value || 0))
          throw new Error(`Transaction ${i + 1} is not the one that was requested.`);
      }
      return hashes;
    }
    const sig = String(body.signature || ''), t = r.data.typed;
    if (lc(ethers.verifyTypedData(t.domain, t.types, t.value, sig)) !== lc(r.data.address)) throw new Error('The signature is from a different account. Switch to ' + r.data.address + ' in your wallet.');
    if (r.data.needApproval && (await token.allowance(r.data.address, PERMIT2)) < r.data.amount) throw new Error('The one-time approval is not confirmed on-chain yet. Wait a few seconds and press the button again.');
    return sig;
  }

  const hits = new Map();
  const limited = (ip) => { const n = Date.now(), a = (hits.get(ip) || []).filter((t) => n - t < 60000); a.push(n); hits.set(ip, a); if (hits.size > 5000) hits.clear(); return a.length > 60; };
  const page = fs.readFileSync(path.join(here, 'connect-page.html'), 'utf8');
  const script = fs.readFileSync(path.join(here, 'connect-page.js'), 'utf8');

  const server = http.createServer(async (req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, {
        'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(body);
    };
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
    try {
      if (limited(ip)) return send(429, 'text/plain', 'Too many requests');
      const u = new URL(req.url, 'http://x');
      if (req.method === 'GET' && u.pathname === '/healthz') return send(200, 'text/plain', 'ok');
      if (req.method === 'GET' && u.pathname === '/') return send(200, 'text/plain', 'Metis Due Diligence wallet connect. Use /connect in the Telegram bot.');
      if (req.method === 'GET' && u.pathname === '/p/connect.js') return send(200, 'text/javascript; charset=utf-8', script);
      let m = u.pathname.match(/^\/c\/([0-9a-f]{32})$/);
      if (req.method === 'GET' && m) return send(200, 'text/html; charset=utf-8', page);
      m = u.pathname.match(/^\/api\/request\/([0-9a-f]{32})$/);
      if (m) {
        const r = reqs.get(m[1]);
        if (!r || r.expires < Date.now()) return send(404, 'application/json', json({ error: 'This link expired or was already used. Send the command in Telegram again.' }));
        if (req.method === 'GET') return send(200, 'application/json', json(view(r)));
        if (req.method === 'POST') {
          let n = 0; const chunks = [];
          for await (const c of req) { n += c.length; if (n > 8192) return send(413, 'application/json', json({ error: 'Too large' })); chunks.push(c); }
          if (++r.tries > 8) { reqs.delete(m[1]); r.reject(new Error('Too many failed attempts. Send the command again.')); return send(429, 'application/json', json({ error: 'Too many attempts. Send the command in Telegram again.' })); }
          let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, 'application/json', json({ error: 'Bad request' })); }
          try {
            const out = await submit(r, body);
            reqs.delete(m[1]); r.resolve(out);
            return send(200, 'application/json', json({ ok: true }));
          } catch (e) { return send(400, 'application/json', json({ error: (e.shortMessage || e.message).slice(0, 200) })); }
        }
      }
      return send(404, 'text/plain', 'Not found');
    } catch (e) { console.error('connect server error', e?.message || e); try { send(500, 'text/plain', 'Server error'); } catch { /* already sent */ } }
  });
  const start = () => new Promise((ok) => server.listen(port, '0.0.0.0', () => ok(server)));
  return { requestLink, requestSign, requestTx, start, server, links, _reqs: reqs };
}
