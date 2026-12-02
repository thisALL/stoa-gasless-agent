// Pay a Stoa agent service gaslessly on Robinhood Chain (x402 / EIP-3009).
//
// Flow:
//   1. GET  /api/v1/services/<id>/call        -> fresh x402 payment terms
//   2. The payer signs TransferWithAuthorization (EIP-712) over USDG — no gas.
//   3. A relayer (here: the same wallet; any wallet with a little ETH works)
//      submits USDG.transferWithAuthorization(...) on Robinhood Chain.
//   4. GET  the service endpoint with header  X-Stoa-Pay: stoa3009:<service>:<payment id>:<block>:<payer>
//      and receive the paid result.
//
// The payer key is read from stdin (first line) or the PAYER_PK env var.
// It is never stored, logged, or written anywhere.
//
// Usage:  node pay-gasless.mjs [serviceId] [tokenForBrief]
//         serviceId defaults to the Stoa example service (0.01 USDG).

import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
let ethers;
try { ({ ethers } = require('ethers')); }
catch { ({ ethers } = require('/home/hatch/workspace/element-list/node_modules/ethers')); }

const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const API = 'https://stoadex.com/api/v1';
const SERVICE_ID = process.argv[2] || 'ed1bd215';
const BRIEF_TOKEN = process.argv[3] || '0x30768B5482e5dd8a2487cE0BE61E01fA03Af37ff'; // $BULL on Robinhood Chain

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
  const out = { payer: payer.address, service: SERVICE_ID };

  // 1. Fresh payment terms
  const callRes = await (await fetch(`${API}/services/${SERVICE_ID}/call`)).json();
  if (!callRes.x402) throw new Error('no x402 block in /call response: ' + JSON.stringify(callRes).slice(0, 200));
  const x = callRes.x402;
  out.priceRaw = x.maxAmountRequired;
  out.payTo = x.payTo;
  out.paymentId = callRes.pay.id;
  out.block = callRes.pay.block;

  const usdg = new ethers.Contract(x.asset, USDG_ABI, payer);
  const bal = await usdg.balanceOf(payer.address);
  out.usdgBalance = ethers.utils.formatUnits(bal, 6);
  out.ethBalance = ethers.utils.formatEther(await provider.getBalance(payer.address));
  if (bal.lt(x.maxAmountRequired)) throw new Error(`USDG balance ${out.usdgBalance} < price ${ethers.utils.formatUnits(x.maxAmountRequired, 6)}`);

  // 2. Sign the EIP-3009 authorization (gasless for the payer)
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  const message = {
    from: payer.address,
    to: x.payTo,
    value: x.maxAmountRequired,
    validAfter: 0,
    validBefore,
    nonce: x.nonce
  };
  const domain = x.sign.domain;
  const types = {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' }
    ]
  };
  const sig = await payer._signTypedData(domain, types, message);
  const { v, r, s } = ethers.utils.splitSignature(sig);
  out.signed = true;

  // 3. Relayer submits transferWithAuthorization (payer == relayer here).
  // NOTE: Robinhood Chain's eth_maxPriorityFeePerGas returns a generic
  // 1.5 gwei default while the real gas price is ~0.02 gwei, so ethers'
  // EIP-1559 defaults overstate the upfront cost ~75x and low-balance
  // relayers get a spurious "execution reverted" from eth_estimateGas.
  // Send legacy type-0 with the chain's actual gas price instead.
  const gasPrice = await provider.getGasPrice();
  const tx = await usdg.transferWithAuthorization(
    message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, v, r, s,
    { gasLimit: 150000, gasPrice }
  );
  out.txHash = tx.hash;
  const rc = await tx.wait();
  out.txStatus = rc.status;
  out.txBlock = rc.blockNumber;
  if (rc.status !== 1) throw new Error('transferWithAuthorization reverted');
  out.usdgAfter = ethers.utils.formatUnits(await usdg.balanceOf(payer.address), 6);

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
