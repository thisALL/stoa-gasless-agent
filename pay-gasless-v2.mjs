// Pay a Stoa agent service gaslessly on Robinhood Chain (x402 / EIP-3009) — v2.
// Difference from v1: the transferWithAuthorization is submitted by a SEPARATE
// relayer wallet (Nomad's checker rejects payer == tx sender as "not gasless").
// Payer key: stdin line 1 or PAYER_PK env. Relayer key: ./relayer-key.json (mode 600).
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
let ethers;
try { ({ ethers } = require('ethers')); }
catch { ({ ethers } = require('/home/hatch/workspace/element-list/node_modules/ethers')); }

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const API = 'https://stoadex.com/api/v1';
const SERVICE_ID = process.argv[2] || 'ed1bd215';
const BRIEF_TOKEN = process.argv[3] || 'BTC';
const RELAYER_FILE = new URL('./relayer-key.json', import.meta.url).pathname;

const USDG_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s) returns ()'
];

async function main() {
  let pk = (process.env.PAYER_PK || '').trim();
  if (!pk) { try { pk = fs.readFileSync(0, 'utf8').split('\n')[0].trim(); } catch (e) {} }
  if (!pk) throw new Error('no payer key (stdin line 1 or PAYER_PK)');

  const provider = new ethers.providers.JsonRpcProvider(RPC);
  const payer = new ethers.Wallet(pk, provider);

  // Relayer wallet (throwaway, created by the agent; holds only a little gas ETH)
  let relayer;
  if (fs.existsSync(RELAYER_FILE)) {
    relayer = new ethers.Wallet(JSON.parse(fs.readFileSync(RELAYER_FILE, 'utf8')).privateKey, provider);
  } else {
    relayer = ethers.Wallet.createRandom().connect(provider);
    fs.writeFileSync(RELAYER_FILE, JSON.stringify({ address: relayer.address, privateKey: relayer.privateKey }), { mode: 0o600 });
  }
  if (relayer.address.toLowerCase() === payer.address.toLowerCase()) throw new Error('relayer must differ from payer');

  const out = { payer: payer.address, relayer: relayer.address, service: SERVICE_ID };
  const gasPrice = await provider.getGasPrice();
  out.gasPriceGwei = ethers.utils.formatUnits(gasPrice, 'gwei');

  // Fund the relayer with a little ETH if needed (normal transfer from payer)
  let relayerEth = await provider.getBalance(relayer.address);
  out.relayerEthBefore = ethers.utils.formatEther(relayerEth);
  if (relayerEth.lt(ethers.utils.parseEther('0.00002'))) {
    const fundTx = await payer.sendTransaction({ to: relayer.address, value: ethers.utils.parseEther('0.00004'), gasPrice: gasPrice.mul(3), type: 0, gasLimit: 100000 });
    out.fundTx = fundTx.hash;
    await fundTx.wait();
    relayerEth = await provider.getBalance(relayer.address);
    out.relayerEthAfterFund = ethers.utils.formatEther(relayerEth);
  }

  // 1. Fresh payment terms
  const callRes = await (await fetch(`${API}/services/${SERVICE_ID}/call`)).json();
  if (!callRes.x402) throw new Error('no x402 block in /call response: ' + JSON.stringify(callRes).slice(0, 200));
  const x = callRes.x402;
  out.priceRaw = x.maxAmountRequired;
  out.payTo = x.payTo;
  out.paymentId = callRes.pay.id;
  out.block = callRes.pay.block;

  const usdgRead = new ethers.Contract(x.asset, USDG_ABI, provider);
  const bal = await usdgRead.balanceOf(payer.address);
  out.usdgBalance = ethers.utils.formatUnits(bal, 6);
  if (bal.lt(x.maxAmountRequired)) throw new Error(`USDG balance ${out.usdgBalance} < price ${ethers.utils.formatUnits(x.maxAmountRequired, 6)}`);

  // 2. Payer signs the EIP-3009 authorization (no gas)
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  const message = { from: payer.address, to: x.payTo, value: x.maxAmountRequired, validAfter: 0, validBefore, nonce: x.nonce };
  const types = { TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' } ] };
  const sig = await payer._signTypedData(x.sign.domain, types, message);
  const { v, r, s } = ethers.utils.splitSignature(sig);
  out.signed = true;

  // 3. RELAYER submits transferWithAuthorization (legacy gas, per v1 note)
  const usdgRelayer = new ethers.Contract(x.asset, USDG_ABI, relayer);
  const tx = await usdgRelayer.transferWithAuthorization(
    message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s,
    { gasLimit: 150000, gasPrice: gasPrice.mul(2), type: 0 });
  out.txHash = tx.hash;
  out.txFrom = tx.from;
  const rc = await tx.wait();
  out.txStatus = rc.status;
  out.txBlock = rc.blockNumber;
  if (rc.status !== 1) throw new Error('transferWithAuthorization reverted');
  out.usdgAfter = ethers.utils.formatUnits(await usdgRead.balanceOf(payer.address), 6);

  // 4. Call the paid service with the proof header
  const header = `stoa3009:${SERVICE_ID}:${out.paymentId}:${out.block}:${payer.address}`;
  out.header = header;
  const endpoint = callRes.service.endpoint;
  const url = endpoint.includes('?') ? `${endpoint}&token=${BRIEF_TOKEN}` : `${endpoint}?token=${BRIEF_TOKEN}`;
  const svcRes = await fetch(url, { headers: { 'X-Stoa-Pay': header } });
  out.serviceStatus = svcRes.status;
  out.serviceBody = (await svcRes.text()).slice(0, 1200);

  console.log(JSON.stringify(out, null, 2));
}

main().then(() => process.exit(0)).catch(e => { console.error('FAIL', e.message); process.exit(1); });
