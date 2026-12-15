# THE ORACLE BOX

**A bounty judge with no brain and no owner.**

A 200,000-parameter chat model living inside Ethereum L1 rules on real [poidh](https://poidh.xyz)
bounties. No server, no API key, no wallet, no build step, nothing to maintain.

Built as an entry to poidh bounty [#1601](https://poidh.xyz/base/bounty/1601) —
*"Build the coolest thing using ChatEVM × poidh"*.

**Live:** https://azet17.github.io/poidh-oracle-box/

![THE ORACLE BOX ruling on poidh bounty #1601](docs/screenshot.png)

---

## What it does

1. You give it a poidh bounty ID.
2. It reads that bounty and **all of its claims straight from the poidh v3 contract** —
   `getBounties(id)` and `getClaimsByBountyId(id, 0)` over a public RPC. No indexer, no API key.
3. It squeezes the bounty into a question the model can actually hear. The model rejects
   anything over **12 bytes**, so the question looks like this:

   ```
   b615 6c The       ← bounty 615, 6 claims, top claim starts with "The"
   ```

4. It asks [ChatEVM](https://chatevm.abxfs.app) for a ruling with a plain, free `eth_call` to
   `0x3165Ad535cFde975687fcB1999a7b6F8E9b1C6D0` on Ethereum mainnet. No transaction, no gas,
   no oracle.
5. It derives a ruling **from the bytes the chain returned** — reply, read bytes, seed and block
   number — and prints a sealed receipt.

## Why a receipt

The model is a 200k-parameter toy and it does not reliably repeat itself: ask twice with the same
prompt and the same seed and you may get different words. That is exactly the problem an
"AI judge" creates, so this app does not pretend otherwise.

The ruling is not the model's opinion. The ruling is a deterministic function of bytes that are
already sealed on chain:

```
ruling = f(reply, read, seed, blockNumber, claimCount)
chit   = sum(all bytes) mod claimCount        → which claim the box leans toward
verdict = xor(all bytes) & 1 ? GRANTED : DENIED
```

Anyone holding the receipt recomputes the same number without trusting this website, the model,
or the author. The app ships that recomputation as the **Recompute ruling** button, and the
**Ask again with same seed** button as an honest demonstration that the model itself is not a
repeatable process.

## What is on chain

| Piece | Where |
| --- | --- |
| Bounty + claims | poidh v3, `0x5555Fa78…f1719` (Base, Arbitrum) / `0xE731dFad…d4232` (Ethereum) |
| The judge | ChatEVM, `0x3165Ad53…1C6D0`, Ethereum mainnet |
| Everything else | your browser tab — no backend exists |

Reads use `eth_call` at `latest`, so the site works for as long as the two contracts exist and a
public RPC answers. There is nothing to deploy, pay for, or keep alive.

## Running it

```bash
git clone https://github.com/Azet17/poidh-oracle-box
cd poidh-oracle-box
python3 -m http.server 8777      # or just open index.html
```

Two files do the work: `index.html` (the interface) and `app.js` (RPC, ABI encoding/decoding,
prompt building, ruling math). No dependencies, no bundler, no framework.

## Notes on the contracts

poidh's frontend bounty IDs include retired v2 bounties, so the URL ID is offset from the v3
contract ID (Base `+986`, Arbitrum `+180`, Ethereum `+0`). `app.js` applies the offset before
calling `getBounties`.

Selectors are pinned constants (`keccak256` of the signature); no hashing library is loaded at
runtime, so the page stays dependency-free.

## Credits

- [poidh](https://poidh.xyz) — *pics or it didn't happen*, an on-chain bounty protocol.
- [ChatEVM](https://chatevm.abxfs.app) by [@RyleyOh](https://x.com/RyleyOh) — a chat model with all
  of its weights deployed into the EVM.
- Bounty [#1601](https://poidh.xyz/base/bounty/1601) for the prompt that started this.

## Honesty

The Box is a toy model and says mostly nonsense. Its rulings carry no authority, no financial
meaning, and no security guarantee. The only serious claim here is narrow and checkable: the
bytes are on chain, and the arithmetic over them is a pure function. Do not use this to settle
anything that matters.

MIT licensed.
