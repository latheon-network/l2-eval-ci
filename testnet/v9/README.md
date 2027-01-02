# V9 on the test chain

**Testnet only. Not reviewed, not audited, development keys. Installed on the test chain on 2 January 2027; no page uses it yet.** V9 is the post-quantum hybrid of
[latheon-network/Latheon](https://github.com/latheon-network/Latheon) (`docs/pq-release-design.md`): every note has a classic half (Groth16) and a post-quantum half (STARK),
and a withdrawal needs both proofs.

| File | What it does |
|---|---|
| `../v9-cmd.sh` | the operator's commands; without an argument it lists them |
| `deploy.mjs` | installs verifier, registry, ten pools (1 to 50,000 LTH), router, payment contract and the contract that moves notes of V8 and V8.1; reads everything back; first note into every pool |
| `relayer.mjs` | the service `relayer-v9` at `/relay9/api` and its commands |
| `guests.mjs` | test wallets for visitors: makes the notes, and the part of the relayer that gives the keys out |
| `smoke.mjs` | a deposit, a payment with a receipt, a refund, withdrawals with and without the relayer, moves from V8.1 and V8, a challenge the relayer must answer |
| `vendor/` | programs, prover, SDK and relayer of Latheon at the commit in `manifest.json`, unchanged; `build.mjs` makes it, the workflow rebuilds and compares it |

## Order on the server

`plan`, `deploy`, `relayer-init`, `relayer-plan`, `relayer-fund`, `relayer-setup`, `docker compose up -d relayer-v9`, `docker compose up -d --force-recreate caddy` (its Caddyfile is new), `smoke`, `guests`.
Every command can be run again. 18 hours later `relayer-status` must show nothing locked.

## What to know

- **It needs money.** 66,666 LTH as the first notes, which stay in the pools (their key: `secret/deploy/v9-first-notes.json`), and about 461,000 LTH for the relayer (`V9_VAULT`, `V9_STAKE`, `V9_GAS`). The relayer pays at
  once and gets its money back 18 hours later; when a vault is empty, payments out of that pool wait. `relayer-unfund` takes out what is free.
- **The relayer must run.** Once a minute it finishes, defends and settles. A challenge that stays unanswered for 18 hours costs 2 LTH of stake a claim and the money it paid out. The server check raises the alarm after 30 minutes.
- **Who can change what.** The registry (verifiers, mode, bonds) only the deployer, and only after 7 days; deposits can be paused by the V8 timelock (24 hours); withdrawals by nobody. One development key stands behind both.
- **A whole proof is dear.** Data is paid at a price that moves: a withdrawal without the relayer cost about 0.16 LTH at 170 gwei a unit and 0.9 LTH at the price of 2 January 2027. The node takes transactions up to 20 LTH (`docker-compose.yml`;
  its own default of 1 LTH refused them, and would have refused the relayer's defence). A defence can cost a little more than the 0.8 LTH that a wrong objection of the kind "no proof published" pays; bonds change only through the registry, after 7 days.
- **Stylus programs expire** a year after activation unless `ArbWasm.codehashKeepalive` is called (Arbitrum's default); nothing here reminds of it yet.
- Nothing of V8, V8.1 or Latheon Pay is changed.

## Rehearsal

`rehearsal/v9/run.sh`, workflow "V9 installation, rehearsal on a local chain": free, on a throw-away chain with the server's node image, ArbOS 61 and the test chain's prices, with these very commands, the service and
the HTTPS proxy, an installation stopped in the middle, and a clock moved by 18 hours.
