// Runs inside the user's wallet browser. No external scripts; talks only to the wallet (window.ethereum) and this server.
(() => {
  const $ = (id) => document.getElementById(id);
  const say = (t, cls) => { const m = $('msg'); m.textContent = t; m.className = cls || ''; };
  const id = location.pathname.split('/').pop();
  const METIS = { chainId: '0x440', chainName: 'Metis Andromeda', nativeCurrency: { name: 'Metis', symbol: 'METIS', decimals: 18 }, rpcUrls: ['https://andromeda.metis.io/?owner=1088'], blockExplorerUrls: ['https://andromeda-explorer.metis.io'] };
  const hex = (s) => '0x' + Array.from(new TextEncoder().encode(s)).map((b) => b.toString(16).padStart(2, '0')).join('');
  const pad = (a) => a.toLowerCase().replace('0x', '').padStart(64, '0');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let req;

  async function ensureChain(eth) {
    const cur = await eth.request({ method: 'eth_chainId' });
    if (parseInt(cur, 16) === 1088) return;
    try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: METIS.chainId }] }); }
    catch (e) { await eth.request({ method: 'wallet_addEthereumChain', params: [METIS] }); }
  }
  async function post(body) {
    const r = await fetch('/api/request/' + id, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Server error ' + r.status);
  }
  async function account(eth) {
    const a = await eth.request({ method: 'eth_requestAccounts' });
    if (!a || !a[0]) throw new Error('No account selected in your wallet.');
    return a[0];
  }

  async function run() {
    const eth = window.ethereum, btn = $('go'); btn.disabled = true;
    try {
      say('Waiting for your wallet...');
      await ensureChain(eth);
      const addr = await account(eth);
      if (req.kind === 'link') {
        const sig = await eth.request({ method: 'personal_sign', params: [hex(req.message), addr] });
        await post({ address: addr, signature: sig });
        $('t').textContent = 'Wallet connected'; btn.style.display = 'none';
        say('Done. Your wallet ' + addr + ' is linked. Go back to Telegram.', 'ok');
        return;
      }
      if (addr.toLowerCase() !== req.address.toLowerCase()) throw new Error('Switch to your linked account ' + req.address + ' in your wallet, then press the button again.');
      if (req.needApproval && !req.approved) {
        say('Step 1 of 2: approve the one-time USDC permission. This transaction needs a little METIS for gas.');
        const data = '0x095ea7b3' + pad(req.permit2) + 'f'.repeat(64);
        const tx = await eth.request({ method: 'eth_sendTransaction', params: [{ from: addr, to: req.token, data }] });
        say('Approval sent, waiting for confirmation...');
        let ok = false;
        for (let i = 0; i < 90 && !ok; i++) {
          const rc = await eth.request({ method: 'eth_getTransactionReceipt', params: [tx] }).catch(() => null);
          if (rc) { if (rc.status !== '0x1') throw new Error('The approval transaction failed. Check your METIS balance and try again.'); ok = true; } else await sleep(2000);
        }
        if (!ok) throw new Error('The approval is taking long. Wait a minute and press the button again.');
        req.approved = true;
      }
      say(req.needApproval ? 'Step 2 of 2: sign the payment. No gas is charged for this signature.' : 'Sign the payment. No gas is charged for this signature.');
      const sig = await eth.request({ method: 'eth_signTypedData_v4', params: [addr, JSON.stringify(req.typedData)] });
      await post({ signature: sig });
      $('t').textContent = 'Payment signed'; btn.style.display = 'none';
      say('Done. Go back to Telegram: your report is being prepared.', 'ok');
    } catch (e) {
      say((e && (e.message || e.reason)) ? String(e.message || e.reason).slice(0, 240) : 'Cancelled in wallet.', 'err');
      btn.disabled = false;
    }
  }

  (async () => {
    try {
      const r = await fetch('/api/request/' + id);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Expired');
      req = d;
      $('t').textContent = d.kind === 'link' ? 'Connect your wallet' : 'Pay for your check';
      $('d').textContent = d.kind === 'link'
        ? 'Sign a message to prove this wallet is yours. It costs nothing and gives the bot no access to your funds.'
        : d.summary + '. You sign a permit from your own wallet; the escrow contract holds the payment until the verifier approves it.';
      if (!window.ethereum) {
        $('open').style.display = 'block';
        const u = location.href;
        $('mm').href = 'https://metamask.app.link/dapp/' + u.replace(/^https?:\/\//, '');
        $('tw').href = 'https://link.trustwallet.com/open_url?coin_id=60&url=' + encodeURIComponent(u);
        $('cp').onclick = () => { try { navigator.clipboard.writeText(u); say('Link copied. Paste it in your wallet browser.', 'ok'); } catch { say(u); } };
        return;
      }
      const b = $('go'); b.style.display = 'block'; b.textContent = d.kind === 'link' ? 'Connect and sign' : 'Continue'; b.onclick = run;
    } catch (e) { $('d').textContent = ''; say(e.message || 'Could not load.', 'err'); }
  })();
})();
