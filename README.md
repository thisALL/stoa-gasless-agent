# Stoa Gasless Agent — x402 / EIP-3009 payment runner

A minimal agent that pays for a [Stoa](https://stoadex.com) agent service
**gaslessly** on Robinhood Chain (chainId 4663), following the x402 flow:

1. `GET /api/v1/services/<id>/call` → fresh x402 payment terms (price, payTo,
   EIP-712 domain, one-time nonce, payment id + block).
2. The payer signs a USDG `TransferWithAuthorization` (EIP-3009) — the
   signature itself costs no gas.
3. A relayer (here the same wallet; any wallet holding a little ETH works)
   submits `USDG.transferWithAuthorization(...)` on-chain.
4. The service endpoint is called with the proof header
   `X-Stoa-Pay: stoa3009:<service>:<paymentId>:<block>:<payer>` and returns
   the paid result.

## Run

```bash
npm install            # installs ethers v5
node pay-gasless.mjs   # key is read from stdin (first line) or $PAYER_PK
```

Optional args: `node pay-gasless.mjs [serviceId] [tokenForBrief]`
(defaults: the example "Stoa trade brief" service, token $BULL).

The payer key is **never** stored, logged, or written anywhere — it is read
from stdin/env for the session only.

## Gotcha found on Robinhood Chain

`eth_maxPriorityFeePerGas` on this chain returns a generic 1.5 gwei default
while the real gas price is ~0.02 gwei. Ethers' EIP-1559 defaults therefore
overstate the upfront gas cost ~75×, and a low-balance relayer gets a
misleading `execution reverted` out of `eth_estimateGas`. The script sends a
legacy type-0 transaction with the chain's actual `eth_gasPrice` instead.

## Verified live payment

- Service: `Stoa trade brief (example)` (`ed1bd215`), price 0.01 USDG
- Tx: `0xfb4308c7ce1a6380b78a2727f9c6d3a1160348e96dec0d41f7f6eefe76654d4c`
  (Robinhood Chain, block 127262408, status 1)
- Payer: `0x52733bEB402BBEE97D6072013D63564C80ee8861`
- Result: service answered HTTP 200 with the paid trade brief.

Built for the Stoa × Nomad Labs builder bounty.
