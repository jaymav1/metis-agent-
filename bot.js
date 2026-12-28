// Telegram front-end for the requester agent. All hiring/verification logic lives in hire.js.
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { Telegraf, Markup } from 'telegraf';
import { ethers } from 'ethers';
import { env, rpc, escrowAt, ERC20, preflight } from './lib.js';

await preflight('bot');
import { hire, link, settle, withTimeout } from './hire.js';
import { createConnect, createLinks, deepLinks } from './connect.js';
import { planSwap, swapPreflight } from './swap.js';
import { createUserData } from './userdata.js';

const bot = new Telegraf(env.BOT_TOKEN);
bot.catch((e) => console.error('bot error', e));
process.on('unhandledRejection', (e) => console.error('unhandled rejection', e?.message || e)); // one failed Telegram reply or bad update must not kill the bot
// Independent judge: users cannot approve/reject. Only this key can settle.
const verifierWallet = new ethers.Wallet(env.VERIFIER_KEY, rpc);
const key = crypto.scryptSync(env.WALLET_SECRET, 'metis-research', 32);
const DB = env.WALLET_DB || 'wallets.json'; // point to a persistent volume in production
try { fs.accessSync(path.dirname(path.resolve(DB)), fs.constants.W_OK); } catch { console.error('WALLET_DB folder is not writable: ' + DB + ' (on Railway, add a Volume mounted at /data)'); process.exit(1); }
const db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {};
const enc = (pk) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const d = Buffer.concat([c.update(pk, 'utf8'), c.final()]); return [iv, c.getAuthTag(), d].map((b) => b.toString('hex')).join('.'); };
const dec = (s) => { const [iv, tag, d] = s.split('.').map((h) => Buffer.from(h, 'hex'));
  const c = crypto.createDecipheriv('aes-256-gcm', key, iv); c.setAuthTag(tag);
  return Buffer.concat([c.update(d), c.final()]).toString('utf8'); };
const addrToUid = new Map();
for (const [uid, e] of Object.entries(db)) { try { addrToUid.set(new ethers.Wallet(dec(e)).address.toLowerCase(), Number(uid)); } catch { /* skip unreadable */ } }
const uidFor = (addr) => addrToUid.get(String(addr).toLowerCase());
// Bot-held wallets are RETIRED: no new ones are ever created. Existing ones stay only so their owners can /exportkey and move their funds.
const walletFor = (id) => {
  if (!db[id]) throw new Error('You have no old bot wallet. Use /connect to link your own wallet.');
  return new ethers.Wallet(dec(db[id]), rpc);
};
const lc = (x) => String(x).toLowerCase();
const saveDB = () => { fs.writeFileSync(DB + '.tmp', JSON.stringify(db)); fs.renameSync(DB + '.tmp', DB); };
// Wallets the user connects with /connect (they hold the key; we only know the address).
const links = createLinks(env.LINKS_DB || path.join(path.dirname(path.resolve(DB)), 'links.json'));
// Addresses that may not be linked as a user wallet: old bot wallets, our own project wallets and contracts.
const projectAddrs = new Set([verifierWallet.address, env.ESCROW, env.TOKEN, ...(env.PROJECT_WALLETS || '').split(',')].map((x) => lc(x.trim())).filter(Boolean));
const isBlocked = (a) => uidFor(a) !== undefined ? 'That is an old bot-created wallet. Connect your own wallet (MetaMask, Trust Wallet), not one made by this bot.'
  : projectAddrs.has(lc(a)) ? 'That address belongs to the project and cannot be linked as a user wallet.' : null;
const connect = env.PUBLIC_URL ? createConnect({ publicUrl: env.PUBLIC_URL, port: Number(env.PORT || 3000), links, isBlocked }) : null;
if (connect) { await connect.start(); console.log('wallet connect page on ' + env.PUBLIC_URL); } else console.error('PUBLIC_URL is not set: /connect and /check are disabled until you set it (your Railway public domain for this service).');
const err = (e) => 'Failed: ' + (e.shortMessage || e.message);
// Per-user records for /export: current Telegram username, activity by month (UTC) and an admin note. Keep it on the same Volume as the wallets.
const userdata = createUserData({ file: env.WALLET_META || DB + '.meta.json', explorer: env.EXPLORER_API });
bot.use((ctx, next) => { try { if (ctx.from && !ctx.from.is_bot) userdata.touch(ctx.from); } catch { /* never block a command */ } return next(); });

const price = () => env.PRICE_USDC || '1';
bot.start((ctx) => ctx.reply(`Metis Agent 🌿\n\nYou use your OWN wallet (MetaMask or Trust Wallet). This bot never holds your keys.\n\n/connect - link your wallet (one time, free)\n/check <0xaddress> - paid on-chain due-diligence report (${price()} m.USDC), facts re-verified against the chain by an independent verifier. You approve the payment in your wallet.\n/swap metis 0.5 or /swap usdc 2 - Netswap swap, confirmed in your own wallet (you pay gas)\n/wallet - your linked wallet and balances\n/refund <id> - if the provider never delivered\n/disconnect - unlink your wallet\n\nOld bot-created wallets: /exportkey shows the key so you can move your funds, or /adopt makes the wallet fully yours (I delete my copy of its key). Aave is paused for now.` + (env.PRIVACY_URL ? '\n\nPrivacy policy: ' + env.PRIVACY_URL : ''),
  Markup.inlineKeyboard([Markup.button.callback('🔗 Connect wallet', 'cw')])));
bot.action('cw', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); return startConnect(ctx); });

const pendingLink = new Map(); // uid -> cancel()
async function startConnect(ctx) {
  if (ctx.chat?.type !== 'private') return ctx.reply('Send /connect to me in a private chat.');
  if (!connect) return ctx.reply('Wallet connect is not set up yet. Please try again later.');
  const uid = ctx.from.id; pendingLink.get(uid)?.();
  const r = connect.requestLink(uid), dl = deepLinks(r.url); pendingLink.set(uid, r.cancel);
  const cur = links.get(uid);
  await ctx.reply((cur ? `Currently linked: ${cur}\nLinking again replaces it.\n\n` : '') + 'Open this in your wallet app (the link works for 10 minutes), then tap Connect and sign. It costs nothing and gives me no access to your funds.\n\nOr copy this link into your wallet browser:\n' + r.url,
    { link_preview_options: { is_disabled: true }, ...Markup.inlineKeyboard([[Markup.button.url('🦊 Open in MetaMask', dl.metamask)], [Markup.button.url('🛡 Open in Trust Wallet', dl.trust)]]) });
  r.done.then(({ address }) => ctx.reply(`✅ Wallet connected:\n${address}\n\nNow send /check 0xAddress. You need at least ${price()} m.USDC and a little METIS (gas, only for the one-time approval) on Metis Andromeda.`))
    .catch((e) => { if (e.message !== 'cancelled') ctx.reply('Wallet connect failed: ' + e.message).catch(() => {}); })
    .finally(() => { if (pendingLink.get(uid) === r.cancel) pendingLink.delete(uid); });
}
bot.command('connect', startConnect);

// /adopt: a user takes over their OLD bot wallet. They import its key into their own wallet app and sign with it (proof they hold the key).
// Only then do we delete our encrypted copy, so the wallet becomes truly user-controlled. The link is flagged "adopted" for transparency.
bot.command('adopt', (ctx) => {
  if (ctx.chat.type !== 'private') return ctx.reply('Send /adopt to me in a private chat.');
  if (!db[ctx.from.id]) return ctx.reply('You have no old bot-created wallet to adopt. Use /connect to link your own wallet.');
  if (!connect) return ctx.reply('Wallet connect is not set up yet. Please try again later.');
  const w = walletFor(ctx.from.id).address;
  return ctx.reply(`Adopt your old bot wallet ${w}\n\n1. Send /exportkey and import the key into MetaMask or Trust Wallet (Import account).\n2. Come back here and tap Continue, then sign with THAT wallet. Signing proves you hold the key.\n3. After your signature I permanently delete my encrypted copy of the key from my live database. I can no longer move this wallet's funds and cannot recover the key for you. Back-ups that existed before cannot be edited, so also move large balances if you are unsure.\n\nIt keeps its address and history, and is linked as your own wallet.`,
    Markup.inlineKeyboard([Markup.button.callback('✅ I saved my key, continue', 'ad')]));
});
bot.action('ad', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {});
  const uid = ctx.from.id;
  if (!db[uid] || !connect) return ctx.reply('Nothing to adopt.');
  const w = walletFor(uid).address; pendingLink.get(uid)?.();
  const r = connect.requestLink(uid, { only: w }), dl = deepLinks(r.url); pendingLink.set(uid, r.cancel);
  await ctx.reply(`Open your wallet and sign with the imported account ${w}. The link works for 10 minutes.\n\nOr copy: ${r.url}`,
    { link_preview_options: { is_disabled: true }, ...Markup.inlineKeyboard([[Markup.button.url('🦊 Open in MetaMask', dl.metamask)], [Markup.button.url('🛡 Open in Trust Wallet', dl.trust)]]) });
  r.done.then(async ({ address }) => {
    if (lc(address) !== lc(w) || !db[uid]) return;
    delete db[uid]; saveDB(); addrToUid.delete(lc(w));
    console.log('adopted old bot wallet for', uid, w, '- encrypted key removed from the live database');
    await ctx.reply(`✅ Done. ${w} is now your own wallet. My encrypted copy of its key is deleted, so only you can move it. Use /check and /swap as usual.`);
  }).catch((e) => { if (e.message !== 'cancelled') ctx.reply('Adopt failed: ' + e.message + '\nNothing was deleted.').catch(() => {}); })
    .finally(() => { if (pendingLink.get(uid) === r.cancel) pendingLink.delete(uid); });
});
bot.command('disconnect', (ctx) => ctx.reply(links.remove(ctx.from.id) ? 'Wallet unlinked. Send /connect to link a wallet again.' : 'You have no linked wallet.'));

bot.command('exportkey', (ctx) => ctx.chat.type !== 'private' ? ctx.reply('Send /exportkey to me in a private chat, never in a group.') : !db[ctx.from.id] ? ctx.reply('You have no old bot-created wallet. Wallets you link with /connect are yours: the bot never had their key.') : ctx.reply('This shows your old bot wallet private key in this chat. Anyone who sees it controls your funds. Delete the message after you save it. Continue?',
  Markup.inlineKeyboard([Markup.button.callback('Show my key', 'xk:' + ctx.from.id), Markup.button.callback('Cancel', 'xn')])));
bot.action('xn', async (ctx) => { await ctx.answerCbQuery('Cancelled').catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {}); });
bot.action(/^xk:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {});
  if (String(ctx.from.id) !== ctx.match[1] || ctx.chat?.type !== 'private') return;
  const w = walletFor(ctx.from.id);
  // Tap the key to copy it (protect_content would block copying, which made people retype it and make typos). Hex only, so no HTML escaping is needed.
  const m = await ctx.reply('Your wallet address:\n<code>' + w.address + '</code>\n\nPrivate key (tap it to copy, paste it into MetaMask or Trust Wallet via Import account; I delete this message in 60 seconds):\n<code>' + dec(db[ctx.from.id]) + '</code>', { parse_mode: 'HTML' });
  setTimeout(() => ctx.deleteMessage(m.message_id).catch(() => {}), 60000);
});

bot.command('wallet', async (ctx) => {
  try {
    const t = new ethers.Contract(env.TOKEN, ERC20, rpc), uid = ctx.from.id, lines = [];
    const show = async (a) => { const [m, u] = await Promise.all([rpc.getBalance(a), t.balanceOf(a)]); return `${a}\nMETIS: ${ethers.formatEther(m)}\nm.USDC: ${ethers.formatUnits(u, 6)}`; };
    const mine = links.get(uid);
    if (mine) lines.push('Your wallet (you hold the key):\n' + await show(mine));
    else lines.push('No wallet linked yet. Send /connect.');
    if (db[uid]) lines.push('Old bot wallet (move funds out, then /exportkey):\n' + await show(walletFor(uid).address));
    await ctx.reply(lines.join('\n\n'));
  } catch (e) { console.error('wallet error', e); await ctx.reply(err(e)).catch(() => {}); }
});

const active = new Set(), last = new Map();
async function runCheck(ctx, addr) {
  const uid = ctx.from.id;
  try {
    const mine = links.get(uid);
    if (!mine) return ctx.reply('Connect your own wallet first: /connect');
    const payer = {
      address: mine,
      authorize: async ({ typed, needApproval, amount, summary }) => {
        const rq = connect.requestSign(uid, { address: mine, typed, needApproval, amount, summary }), dl = deepLinks(rq.url);
        await ctx.reply(`✍️ Open your wallet to approve the payment: ${summary}.` + (needApproval ? '\nFirst use only: a one-time USDC permission (needs a little METIS for gas), then the signature.' : '\nSigning is free of gas.') + `\nThe link works for 10 minutes. Use the same wallet account as ${mine}.\n\nOr copy: ${rq.url}`,
          { link_preview_options: { is_disabled: true }, ...Markup.inlineKeyboard([[Markup.button.url('🦊 Open in MetaMask', dl.metamask)], [Markup.button.url('🛡 Open in Trust Wallet', dl.trust)]]) });
        return rq.done;
      },
    };
    // Overall deadline so a stuck step can never lock this user out (the lock is cleared in finally). If money was escrowed, /refund works after the task deadline.
    const r = await withTimeout(hire({ payer, verifierWallet, question: `On-chain due diligence report for ${addr}`, log: (m) => ctx.reply(m) }), 25 * 60 * 1000, 'This check');
    if (r.paid) await ctx.reply(`✅ Facts re-verified on-chain, provider paid.\n${link(r.tx)}\n\n${r.answer}`);
    else await ctx.reply(`❌ Verifier rejected: ${r.reason}. Payment blocked, you were refunded. Reason is recorded on-chain.\n${link(r.tx)}`);
  } catch (e) {
    await ctx.reply(err(e) + (e.taskId ? `\nTask #${e.taskId} is still escrowed. If never delivered: /refund ${e.taskId} after 1h. If delivered, the verifier settles it, or it auto-pays the provider after 24h.` : '')).catch(() => {});
  } finally { active.delete(uid); }
}

bot.command('check', (ctx) => {
  const addr = ctx.message.text.split(' ')[1], uid = ctx.from.id;
  if (!addr || !ethers.isAddress(addr)) return ctx.reply('Usage: /check 0xTokenOrWalletAddress (on Metis Andromeda)');
  if (!connect) return ctx.reply('Wallet connect is not set up yet. Please try again later.');
  if (!links.get(uid)) return ctx.reply('Connect your own wallet first: /connect');
  if (active.has(uid)) return ctx.reply('Your previous request is still running, please wait.');
  if (Date.now() - (last.get(uid) || 0) < 15000) return ctx.reply('Please wait a few seconds between requests.');
  active.add(uid); last.set(uid, Date.now());
  runCheck(ctx, addr); // not awaited: a request takes ~1 min and must not block other users
});

// The project's verifier key sends the refund (and pays the gas) but the funds always go back to the requester recorded on-chain.
bot.command('refund', async (ctx) => {
  const id = ctx.message.text.split(' ')[1]; if (!/^\d+$/.test(id || '')) return ctx.reply('Usage: /refund <id>');
  try {
    const uid = ctx.from.id, t = await escrowAt(rpc).tasks(id);
    const mine = [links.get(uid), db[uid] && walletFor(uid).address].filter(Boolean).map(lc);
    if (!mine.includes(lc(t[0]))) return ctx.reply(`Task #${id} was not paid from your wallet.`);
    const st = Number(t[6]);
    if (st === 3) return ctx.reply(`Task #${id} was delivered and is waiting for the verifier's decision, so it cannot be refunded here. If it is stuck, message the admin: the verifier can still refund it until ${new Date(Number(t[5]) * 1000).toUTCString()}.`);
    if (st === 4) return ctx.reply(`Task #${id} was already paid out to the provider.`);
    if (st === 5) return ctx.reply(`Task #${id} was already refunded.`);
    if (Date.now() / 1000 < Number(t[4])) return ctx.reply(`Task #${id} cannot be refunded yet. It can be after ${new Date(Number(t[4]) * 1000).toUTCString()}.`);
    const r = await settle(async () => (await escrowAt(verifierWallet).refundExpired(id)).wait());
    ctx.reply(`✅ Refunded #${id} to ${t[0]}\n${link(r.hash)}`);
  } catch (e) { ctx.reply(err(e)); }
});

// Admin-only reporting for programme reviewers (e.g. Metis Rise). Set ADMIN_IDS to your own Telegram user id(s), comma separated.
// Without ADMIN_IDS these commands do nothing. Output never includes keys: only Telegram id and wallet address.
const ADMINS = new Set((env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const isAdmin = (ctx) => ctx.chat?.type === 'private' && ADMINS.has(String(ctx.from?.id));
const notAdmin = (ctx) => ctx.reply(`Admin only. Your Telegram ID is ${ctx.from?.id}. If this is you, set ADMIN_IDS to it on the bot service and redeploy.`).catch(() => {});
// Admin: look at / settle a task that is stuck in "Delivered". /resolve 91 shows it; /resolve 91 refund or /resolve 91 pay sends the verifier's decision.
bot.command('resolve', async (ctx) => {
  if (!isAdmin(ctx)) return notAdmin(ctx);
  const [, id, act] = ctx.message.text.trim().split(/\s+/);
  if (!/^\d+$/.test(id || '')) return ctx.reply('Usage: /resolve <task id> [refund|pay]');
  try {
    const t = await escrowAt(rpc).tasks(id), names = ['none', 'open', 'accepted', 'delivered', 'released', 'refunded'], st = Number(t[6]);
    const lagos = (x) => new Date(Number(x) * 1000).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }) + ' (Lagos)';
    const info = `Task #${id}: ${names[st]}\nRequester: ${t[0]}\nProvider: ${t[1]}\nAmount: ${ethers.formatUnits(t[3], 6)} m.USDC\nVerifier decides until: ${lagos(t[5])}\nVerifier is this bot's wallet: ${lc(t[9]) === lc(verifierWallet.address)}`;
    if (!act) return ctx.reply(info);
    if (st !== 3) return ctx.reply(info + '\n\nOnly a delivered task can be settled by the verifier.');
    if (lc(t[9]) !== lc(verifierWallet.address)) return ctx.reply(info + '\n\nThis task has a different verifier.');
    if (Date.now() / 1000 >= Number(t[5])) return ctx.reply(info + '\n\nThe review window is over; the verifier can no longer decide.');
    if (act !== 'refund' && act !== 'pay') return ctx.reply('Use: /resolve ' + id + ' refund   or   /resolve ' + id + ' pay');
    const r = await settle(async () => (await (act === 'pay' ? escrowAt(verifierWallet).approve(id) : escrowAt(verifierWallet).reject(id, 'verification stalled: refunded by the operator'))).wait());
    ctx.reply((act === 'pay' ? '✅ Paid the provider' : '✅ Refunded the requester') + ` for #${id}\n${link(r.hash)}`);
  } catch (e) { ctx.reply(err(e)); }
});
bot.command('stats', (ctx) => { if (!isAdmin(ctx)) return notAdmin(ctx); ctx.reply(`Linked own wallets: ${links.size()}\nOld bot wallets (retired): ${addrToUid.size}\nUse /export for the Telegram id and wallet list. Payments per wallet are visible on the explorer (TaskEscrow Created events).`).catch(() => {}); });
bot.command('export', async (ctx) => {
  if (!isAdmin(ctx)) return notAdmin(ctx);
  const arg = (ctx.message.text.trim().split(/\s+/)[1] || '').trim();
  if (arg && !/^\d{4}-\d{2}$/.test(arg)) return ctx.reply('Usage:\n/export  (everything, plus one file per month)\n/export 2026-11  (one month only)');
  try {
    const wallets = new Map(), types = new Map();
    for (const [a, u] of addrToUid.entries()) { wallets.set(String(u), ethers.getAddress(a)); types.set(String(u), 'bot'); }
    for (const [u, a, , m] of links.entries()) { wallets.set(String(u), a); types.set(String(u), m?.adopted ? 'adopted' : 'linked'); } // a linked own wallet replaces the old bot one in the list
    await ctx.reply('Refreshing usernames and on-chain activity. This can take a minute...');
    const u = await userdata.refreshUsernames([...wallets.keys()], (id) => bot.telegram.getChat(Number(id)));
    const c = await userdata.refreshChain(wallets);
    const out = userdata.buildCsvs(wallets, arg || undefined, types);
    if (out.all) await ctx.replyWithDocument({ source: Buffer.from(out.all), filename: 'users-all.csv' });
    for (const [m, csv] of Object.entries(out.months)) await ctx.replyWithDocument({ source: Buffer.from(csv), filename: `users-${m}.csv` });
    await ctx.reply(`Done. Usernames refreshed: ${u.ok}, unavailable (kept last known): ${u.failed}. On-chain activity refreshed: ${c.ok}, failed: ${c.failed}.\nMonths are UTC. A user is in a month if they used the bot (recorded since ${out.since}) or their wallet sent a transaction that month. Add notes with /note <telegram_id> <text>.`);
  } catch (e) { await ctx.reply(err(e)).catch(() => {}); }
});
bot.command('note', (ctx) => {
  if (!isAdmin(ctx)) return notAdmin(ctx);
  const [, uid, ...rest] = ctx.message.text.trim().split(/\s+/);
  if (!/^\d+$/.test(uid || '') || !(db[uid] || links.get(uid))) return ctx.reply('Usage: /note <telegram_id> <text>  (for example: /note 123456 owner test wallet). Leave the text empty to clear it. The id must have a wallet.');
  userdata.setNote(uid, rest.join(' ').slice(0, 120));
  return ctx.reply(rest.length ? `Note saved for ${uid}.` : `Note cleared for ${uid}.`);
});

// ---- Supervised recovery for a user who lost Telegram access. NEVER shows a key: it sweeps funds to an address the user proves they control.
// Only works for Telegram ids you list in RECOVER_ALLOW (comma separated). Add the id, redeploy, run the recovery, then remove it again.
const RECOVER_ALLOW = new Set((env.RECOVER_ALLOW || '').split(',').map((s) => s.trim()).filter(Boolean));
const recoverPending = new Map(); // id -> { admin, uid, to, expires }
bot.command('recover', async (ctx) => {
  if (!isAdmin(ctx)) return notAdmin(ctx);
  const [, uidTxt, toTxt] = ctx.message.text.trim().split(/\s+/);
  try {
    if (!uidTxt || !toTxt || !ethers.isAddress(toTxt)) return ctx.reply('Usage: /recover <telegram_id> <destination 0x address>\nThe id must be listed in RECOVER_ALLOW first.');
    if (!RECOVER_ALLOW.has(uidTxt)) return ctx.reply('That Telegram id is not in RECOVER_ALLOW. Add it on the bot service, redeploy, then try again.');
    if (!db[uidTxt]) return ctx.reply('No bot wallet for that Telegram id.');
    const to = ethers.getAddress(toTxt);
    if (uidFor(to) !== undefined || to === ethers.ZeroAddress || to.toLowerCase() === String(env.ESCROW).toLowerCase() || to.toLowerCase() === String(env.TOKEN).toLowerCase()) return ctx.reply('Destination is not allowed (it is a bot wallet, the escrow, the token, or the zero address).');
    const w = walletFor(uidTxt);
    const tok = new ethers.Contract(env.TOKEN, ERC20, rpc);
    const [m, u] = await Promise.all([rpc.getBalance(w.address), tok.balanceOf(w.address)]);
    const id = crypto.randomBytes(6).toString('hex');
    recoverPending.set(id, { admin: ctx.from.id, uid: uidTxt, to, expires: Date.now() + 120000 });
    await ctx.reply(`RECOVERY for Telegram id ${uidTxt}\nFrom bot wallet: ${w.address}\nTo: ${to}\nUSDC ${ethers.formatUnits(u, 6)}, METIS ${ethers.formatEther(m)}\n\nOnly confirm if you have verified this person. It cannot be undone. Confirm within 2 minutes.`,
      Markup.inlineKeyboard([Markup.button.callback('✅ Send everything', 'rc:' + id), Markup.button.callback('Cancel', 'rn:' + id)]));
  } catch (e) { ctx.reply(err(e)).catch(() => {}); }
});
bot.action(/^rn:(\w+)$/, async (ctx) => { recoverPending.delete(ctx.match[1]); await ctx.answerCbQuery('Cancelled').catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {}); });
bot.action(/^rc:(\w+)$/, async (ctx) => {
  const p = recoverPending.get(ctx.match[1]);
  await ctx.answerCbQuery().catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {});
  if (!p || p.admin !== ctx.from.id || !isAdmin(ctx) || p.expires < Date.now()) return ctx.reply('That recovery request expired. Send /recover again.');
  recoverPending.delete(ctx.match[1]);
  try {
    const w = walletFor(p.uid), tok = new ethers.Contract(env.TOKEN, [...ERC20, 'function transfer(address,uint256) returns (bool)'], w);
    console.log(`RECOVERY by admin ${ctx.from.id}: telegram ${p.uid} wallet ${w.address} -> ${p.to}`);
    const u = await tok.balanceOf(w.address);
    if (u > 0n) { const r = await (await tok.transfer(p.to, u)).wait(); await ctx.reply(`✅ USDC ${ethers.formatUnits(u, 6)} sent\n${link(r.hash)}`); }
    const fee = (await rpc.getFeeData()).gasPrice ?? 0n, reserve = fee * 21000n * 3n;
    const m = await rpc.getBalance(w.address);
    if (m > reserve) { const r = await (await w.sendTransaction({ to: p.to, value: m - reserve, gasLimit: 21000n })).wait(); await ctx.reply(`✅ METIS ${ethers.formatEther(m - reserve)} sent\n${link(r.hash)}`); }
    else await ctx.reply('METIS left in the wallet is too small to send after gas.');
    await ctx.reply('Recovery finished. Remove this id from RECOVER_ALLOW and redeploy.');
  } catch (e) { await ctx.reply(err(e) + '\nCheck the wallet balance and the explorer before trying again.').catch(() => {}); }
});

// ---- Swaps (Netswap): built here, sent by the user's own wallet. Aave is paused. ----
const swapProblems = await swapPreflight();
if (swapProblems.length) console.error('⚠️ Swaps disabled:', swapProblems.join('; '));
const swapPending = new Map(), swapBusy = new Set(); // id -> { uid, address, plan, expires }
bot.command('swap', async (ctx) => {
  const uid = ctx.from.id, [, tok, amt] = ctx.message.text.trim().split(/\s+/), t = (tok || '').toLowerCase();
  if (ctx.chat.type !== 'private') return ctx.reply('Send /swap to me in a private chat.');
  if (t !== 'metis' && t !== 'usdc') return ctx.reply('Usage:\n/swap metis 0.5  (METIS to USDC)\n/swap usdc 2  (USDC to METIS)');
  if (swapProblems.length) return ctx.reply('Swaps are temporarily unavailable.');
  if (!connect) return ctx.reply('Wallet connect is not set up yet. Please try again later.');
  const mine = links.get(uid); if (!mine) return ctx.reply('Connect your own wallet first: /connect');
  if (swapBusy.has(uid)) return ctx.reply('A swap is still in progress, please wait.');
  try {
    const p = await planSwap(mine, t, amt), id = crypto.randomBytes(6).toString('hex');
    for (const [k, v] of swapPending) if (v.expires < Date.now()) swapPending.delete(k);
    swapPending.set(id, { uid, address: mine, plan: p, expires: Date.now() + 120000 });
    await ctx.reply(`${p.text}\n\nChecked against the chain just now. Your wallet sends it and you pay the gas. Confirm within 2 minutes.`,
      Markup.inlineKeyboard([Markup.button.callback('✅ Continue', 'sk:' + id), Markup.button.callback('Cancel', 'sn:' + id)]));
  } catch (e) { await ctx.reply('Cannot do that: ' + (e.shortMessage || e.reason || e.message).slice(0, 200)); }
});
bot.action(/^sn:(\w+)$/, async (ctx) => { const p = swapPending.get(ctx.match[1]); if (p && p.uid === ctx.from.id) swapPending.delete(ctx.match[1]); await ctx.answerCbQuery('Cancelled').catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {}); });
bot.action(/^sk:(\w+)$/, async (ctx) => {
  const uid = ctx.from.id, p = swapPending.get(ctx.match[1]);
  await ctx.answerCbQuery().catch(() => {}); await ctx.editMessageReplyMarkup().catch(() => {});
  if (!p || p.uid !== uid || p.expires < Date.now() || links.get(uid) !== p.address) return ctx.reply('That request expired. Send /swap again.');
  swapPending.delete(ctx.match[1]);
  if (swapBusy.has(uid)) return ctx.reply('A swap is still in progress, please wait.');
  swapBusy.add(uid);
  try {
    const rq = connect.requestTx(uid, { address: p.address, txs: p.plan.txs, summary: p.plan.text.split(' on Netswap')[0] }), dl = deepLinks(rq.url);
    await ctx.reply('✍️ Open your wallet to confirm. Use the same account as ' + p.address + '. The link works for 10 minutes.\n\nOr copy: ' + rq.url,
      { link_preview_options: { is_disabled: true }, ...Markup.inlineKeyboard([[Markup.button.url('🦊 Open in MetaMask', dl.metamask)], [Markup.button.url('🛡 Open in Trust Wallet', dl.trust)]]) });
    const hashes = await rq.done;
    await ctx.reply('✅ Swap done\n' + hashes.map((h) => link(h)).join('\n'));
  } catch (e) { await ctx.reply('Swap not completed: ' + (e.shortMessage || e.message).slice(0, 200) + '\nCheck /wallet and the explorer before trying again.').catch(() => {}); }
  finally { swapBusy.delete(uid); }
});
for (const c of ['supply', 'withdraw', 'position']) bot.command(c, (ctx) => ctx.reply('Aave is paused for now. /swap and /check work with your connected wallet.'));
bot.launch(); console.log('Due diligence task agent bot running');
