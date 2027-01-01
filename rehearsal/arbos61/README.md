# ArbOS 51 to 61: the rehearsal

V9 step 6. An ArbOS upgrade cannot be undone, so it is rehearsed before the test chain gets it. Two parts; neither touches the live chain.

| | Part 1, `run.sh` | Part 2, workflow `arbos61-stack` |
|---|---|---|
| Where | one local node, no parent chain | a new throw-away chain on Arbitrum Sepolia with the server's own scripts |
| Shows | contracts, money from before, gas, V9 | module root, validator, batches, a withdrawal to the parent chain, faucet, relayer, explorer |
| Cost | nothing | a little Arbitrum Sepolia ETH |
| State | **passed 1 January 2027** | **passed 1 January 2027** |

## Part 1, 1 January 2027: 43 checks passed, 0 failed

Run [53094990485](https://github.com/latheon-network/l2-eval-ci/actions/runs/53094990485), results in the `results` branch. From the server's node v3.11.2 and ArbOS 51 to
v3.13.0 and ArbOS 61, with V5 to V8.1 and QR payments V3 on the chain.

- Replacing only the node changes nothing for users, and **the old node starts again on the data of the new one**. This way back ends with ArbOS 61.
- The upgrade takes effect with the next block. Notes deposited before it were withdrawn after it, from V8 and from V8.1.
- Withdrawals cost the same. Deposits differ because the trees are fuller, not because of ArbOS: compare the two columns of ArbOS 51.
- **Stylus programs activated before the upgrade stop answering** until `activateProgram` is called again (Stylus version 2 to 3). The test chain has none. So V9 is
  deployed after the upgrade, not before.
- **Node v3.13.0 refuses `eth_estimateGas` for an activation** (`stylus activations not allowed for this request`) unless it runs with `--execution.stylus-target.allow-offchain-activation`.
  A deployment sends a fixed gas limit instead; the public node keeps the default.
- V9 on ArbOS 61: `e2e-move`, `e2e-v9`, `e2e-pay-relayer`, all passed.

L2 gas:

| Step | ArbOS 51, old node | ArbOS 51, new node | ArbOS 61 | change |
|---|---|---|---|---|
| v6: router deposit 11 LTH (2 notes) | 1,749,602 | 1,661,022 | 1,661,010 | -5.06 % |
| v6: withdrawMany 2 notes with fees | 625,860 | 625,872 | 625,884 | 0.00 % |
| v6: router deposit 999 LTH (23 notes) | 16,229,532 | 16,152,723 | 16,136,459 | -0.57 % |
| v7: router deposit 11 LTH (2 notes) | 1,749,602 | 1,661,022 | 1,661,022 | -5.06 % |
| v7: withdrawMany 2 notes with fees | 625,800 | 625,860 | 625,872 | 0.01 % |
| v7: router deposit 999 LTH (23 notes) | 16,229,556 | 16,152,663 | 16,136,447 | -0.57 % |
| v8: router deposit 12 LTH (3 notes) | 2,436,669 | 2,352,511 | 2,342,621 | -3.86 % |
| v8: pool withdraw 1 note | 306,417 | 306,405 | 306,393 | -0.01 % |
| v8: withdrawMany 3 notes (1 skipped) with fees | 630,829 | 630,853 | 630,853 | 0.00 % |
| v8: router deposit 999 LTH (23 notes) | 16,251,732 | 16,175,020 | 16,163,716 | -0.54 % |
| v81-pools: router deposit 6 LTH (2 notes) | 1,778,366 | 1,749,211 | 1,739,121 | -2.21 % |
| v81-pools: QR payment 2 LTH from a 5 note | 2,631,491 | 2,636,436 | 2,636,046 | 0.17 % |
| v81-pools: withdraw one change note | 306,078 | 306,030 | 306,066 | -0.00 % |
| v81-pools: router deposit 16666 LTH (9 notes) | 7,806,377 | 7,654,430 | 7,634,250 | -2.20 % |
| v81-pools: withdrawMany 9 notes | 2,382,499 | 2,382,475 | 2,382,403 | -0.00 % |

Not covered by part 1: QR payments V1 and V2 (V3 was tested; all three call the same pools), the bridge, the explorer, the validator.

## Part 2, 1 January 2027: passed in the fourth run

Run [53128867609](https://github.com/latheon-network/l2-eval-ci/actions/runs/53128867609), results in the `results` branch. On ArbOS 61, with the server's own scripts:

- `wait-root` took 2 minutes there (assertions every 30 s), then restart, ArbOS 61 at block 79, forced inclusion after 12 hours.
- `smoke-v6`, `smoke-v7`, `smoke-v8` and `smoke-v81-pools` passed, the faucet and the relayer answered.
- 6 LTH went through the relayer over HTTPS to an address that never had a coin.
- **10 LTH were withdrawn to Arbitrum Sepolia**: the validator proved ArbOS 61 blocks with consensus-v61 and the assertion was confirmed
  ([transaction](https://sepolia.arbiscan.io/tx/0x5644fcf023e3bf5fb2e0e5f9ffaa9bfcd479cf044c88d59eefbf8048d2193597)).
- Batches, the explorer and the node's log were in order.

The challenge period there is 10 parent blocks, far shorter than on the live chain. Cost: about 0.001 ETH.

To repeat it: GitHub, Actions, "ArbOS 61 rehearsal, server stack on Arbitrum Sepolia", Run workflow. About 20 minutes. It needs `REHEARSAL_DEPLOYER_KEY` with at least
0.06 ETH on Arbitrum Sepolia; what the batch poster and the validator do not use comes back.

### What the earlier runs found

Run [53119087163](https://github.com/latheon-network/l2-eval-ci/actions/runs/53119087163): node, module root, ArbOS 61 and the 12-hour delay went through in
two minutes, `smoke-v6` and `smoke-v7` passed on ArbOS 61, and then **the whole node stopped**: its validator still proved with the old module root, which does not know ArbOS 61, and a failed
validation is fatal for the node. Setting the root in the contract is not enough. In BoLD an assertion is proven with the root its parent recorded, so the new root counts from the second
assertion after the change. `wait-root` waits for that, and `arbos` now refuses to run earlier, both by the contract and by the running node's own log.

The next run, [53123620407](https://github.com/latheon-network/l2-eval-ci/actions/runs/53123620407), did it in the new order: the early attempt was refused, `wait-root` took two minutes (assertions every 30 s there), and after the
upgrade all smoke tests passed, batches went out and the validator validated ArbOS 61 blocks with the new root. It stopped while waiting for the withdrawal: one of the nodes behind the public
RPC of Arbitrum Sepolia was a few blocks behind and refused a question. Since then `chain.mjs` asks such questions again (tried against a stand-in parent that failed 28 % of the requests), and the
checks after the upgrade are independent of each other.

(The first run, 53116053946, stopped before creating a chain: a new Ubuntu on GitHub's runners, whose `sudo` ignores `-E`.)

## The live chain, 1 January 2027: done

Node at 13:49 UTC, module root at 13:56, `wait-root` 150 minutes, ArbOS 61 at 16:45 from block 28036 (`0x944053b02bd05a2af73e1bf1df421eed949e224aa761d8a98eb7cee7905171a6`), the 12-hour delay at 16:46. In this order:

## The order on the server

Each command refuses to run before the one above it is done; `upgrade-info` sends nothing.

0. `./upgrade-check.sh`: does the new image accept this server's own config. Changes nothing.
1. `NITRO_IMAGE` in `.env`, `docker compose up -d nitro`, `./chain-cmd.sh upgrade-info`. Way back: the old image.
2. `./chain-cmd.sh wasm-root`. Way back: the same call with the old root, which is printed.
3. `./chain-cmd.sh wait-root`, inside tmux. Two assertions; on the live chain, with batches every hour and assertions every 15 minutes at most, expect a few hours. Nothing changes for users meanwhile.
   Then `docker compose restart nitro`.
4. `CONFIRM=61 ./chain-cmd.sh arbos`. **No way back.**
5. `./chain-cmd.sh delay`: forced inclusion after 12 hours instead of 96. The other side of it: if our server posts no batches for more than 12 hours, messages in them fall out of the
   allowed time window and the last blocks can change. The server alert comes after 2 hours without a batch.
