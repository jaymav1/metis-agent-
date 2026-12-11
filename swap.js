// Swaps on Netswap for a user's OWN wallet. The bot only builds the transactions and checks them against the chain;
// the user's wallet sends them (see connect.js requestTx) and pays the gas. Aave stays paused (code kept in actions.js).
import { ethers } from 'ethers';
import { env, rpc, ERC20 } from './lib.js';

const ROUTER = env.NETSWAP_ROUTER || '0x1E876cCe41B7b844FDe09E38Fa1cf00f213bFf56';
const METIS = '0xdeaddeaddeaddeaddeaddeaddeaddeaddead0000'; // the router's "Metis" path token
const USDC = env.TOKEN;
const MAX_USD = Number(env.ACTION_MAX_USDC || 10);
const SLIPPAGE_BPS = BigInt(env.SLIPPAGE_BPS || 100);
const GAS_RESERVE = ethers.parseEther('0.02');
const ROUTER_ABI = [
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function swapExactMetisForTokens(uint256 amountOutMin,address[] path,address to,uint256 deadline) payable returns (uint256[])',
  'function swapExactTokensForMetis(uint256 amountIn,uint256 amountOutMin,address[] path,address to,uint256 deadline) returns (uint256[])',
];
const rIface = new ethers.Interface(ROUTER_ABI), tIface = new ethers.Interface(ERC20);
const fmtU = (v) => ethers.formatUnits(v, 6);
const fmtM = (v) => Number(ethers.formatEther(v)).toFixed(4);
const parseAmt = (s, dec) => { try { const v = ethers.parseUnits(String(s), dec); return v > 0n ? v : null; } catch { return null; } };
const WINDOW = 1800; // seconds the user has to confirm in the wallet

// kind: 'metis' (METIS -> USDC) or 'usdc' (USDC -> METIS). Returns { text, txs:[{label,to,data,value}] }.
export async function planSwap(address, kind, arg) {
  const router = new ethers.Contract(ROUTER, ROUTER_ABI, rpc), usdc = new ethers.Contract(USDC, ERC20, rpc);
  const [gas, bal] = [await rpc.getBalance(address), await usdc.balanceOf(address)];
  if (gas < GAS_RESERVE) throw new Error(`Add METIS for gas first (you have ${fmtM(gas)}, keep at least 0.02 free).`);
  const deadline = Math.floor(Date.now() / 1000) + WINDOW;

  if (kind === 'metis') {
    const amt = parseAmt(arg, 18); if (!amt) throw new Error('Usage: /swap metis 0.5');
    if (amt + GAS_RESERVE > gas) throw new Error('Not enough METIS (0.02 is kept for gas).');
    const out = (await router.getAmountsOut(amt, [METIS, USDC]))[1];
    if (Number(fmtU(out)) > MAX_USD) throw new Error(`Max ${MAX_USD} USD per swap while in beta.`);
    const min = out - (out * SLIPPAGE_BPS) / 10000n;
    await router.swapExactMetisForTokens.staticCall(min, [METIS, USDC], address, deadline, { value: amt, from: address }); // dry run
    return { text: `Swap ${ethers.formatEther(amt)} METIS -> about ${fmtU(out)} USDC (min ${fmtU(min)}, ${SLIPPAGE_BPS / 100n}% slippage) on Netswap.`,
      txs: [{ label: 'swap', to: ROUTER, value: amt, data: rIface.encodeFunctionData('swapExactMetisForTokens', [min, [METIS, USDC], address, deadline]) }] };
  }
  if (kind === 'usdc') {
    const amt = parseAmt(arg, 6); if (!amt) throw new Error('Usage: /swap usdc 2');
    if (Number(fmtU(amt)) > MAX_USD) throw new Error(`Max ${MAX_USD} USD per swap while in beta.`);
    if (amt > bal) throw new Error(`You only have ${fmtU(bal)} USDC.`);
    const out = (await router.getAmountsOut(amt, [USDC, METIS]))[1];
    const min = out - (out * SLIPPAGE_BPS) / 10000n;
    const txs = [];
    if ((await usdc.allowance(address, ROUTER)) < amt) txs.push({ label: 'approve USDC (exact amount)', to: USDC, value: 0n, data: tIface.encodeFunctionData('approve', [ROUTER, amt]) });
    else await router.swapExactTokensForMetis.staticCall(amt, min, [USDC, METIS], address, deadline, { from: address }); // dry run (only possible once approved)
    txs.push({ label: 'swap', to: ROUTER, value: 0n, data: rIface.encodeFunctionData('swapExactTokensForMetis', [amt, min, [USDC, METIS], address, deadline]) });
    return { text: `Swap ${fmtU(amt)} USDC -> about ${fmtM(out)} METIS (min ${fmtM(min)}, ${SLIPPAGE_BPS / 100n}% slippage) on Netswap. ${txs.length} transaction(s) in your wallet.`, txs };
  }
  throw new Error('Usage:\n/swap metis 0.5  (METIS to USDC)\n/swap usdc 2  (USDC to METIS)');
}

// Startup check: router has code and quotes a USDC/METIS route. Returns a list of problems.
export async function swapPreflight() {
  const bad = [];
  try {
    if ((await rpc.getCode(ROUTER)) === '0x') bad.push(`Netswap router has no code at ${ROUTER}`);
    else { const q = await new ethers.Contract(ROUTER, ROUTER_ABI, rpc).getAmountsOut(ethers.parseUnits('1', 6), [USDC, METIS]).catch(() => null); if (!q || q[1] === 0n) bad.push('Netswap has no usable USDC/METIS route'); }
  } catch (e) { bad.push('check failed: ' + (e.shortMessage || e.message)); }
  return bad;
}
