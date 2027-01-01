#!/usr/bin/env bash
# Step 6 of V9, part 1: the way from ArbOS 51 to 61 on a LOCAL chain, with everything of Latheon that runs today, then V9 itself.
#   1. a chain as ours: the server's node version, ArbOS 51; all contracts of the test chain (V5 to V8.1, QR payments) and private money in them;
#   2. only the node is replaced; everything again; the way back to the old node is tried on a copy of the data;
#   3. ArbOS 51 -> 61; everything again, the money from before is withdrawn;
#   4. V9 on ArbOS 61: router, wallet, relayer, receipts, moving old notes.
# Needs docker, Node 22 and a built checkout of latheon-network/Latheon in $LATHEON. Nothing touches the test chain. Results in $OUT.
set -uo pipefail
cd "$(dirname "$0")"; export LATHEON OUT; OUT=${OUT:-$PWD/out}; CFG=$OUT/cfg; mkdir -p "$CFG"; chmod 755 "$OUT" "$CFG"; . ./node.sh
OLD=${OLD_IMAGE:-offchainlabs/nitro-node:v3.11.2-3599aca}; NEW=${NEW_IMAGE:-offchainlabs/nitro-node:v3.13.0-b72783f}; bad=0
TN=$(cd ../../testnet/latheon && pwd); export DEPLOYER_KEY=$KEY L3_RPC=$RPC STATE_DIR=$OUT/secret LATHEON_REPO=$LATHEON V8_TIMELOCK_DELAY=60
say() { echo; echo "======== $*"; }
step() { PHASE=$PHASE node steps.mjs "$1" "$OUT" || bad=1; }
record() { node -e 'require("fs").appendFileSync(process.argv[1]+"/checks.jsonl",JSON.stringify({phase:process.argv[2],check:process.argv[3],ok:process.argv[4]==="0",detail:process.argv[5]||""})+"\n")' "$OUT" "$PHASE" "$1" "$2" "${3:-}"; [ "$2" = 0 ] && echo "PASS $1" || { echo "FAIL $1"; bad=1; }; }
server() { # the server's own scripts, as ./latheon-cmd.sh runs them
  export OUT_DIR=$OUT/deployed; mkdir -p "$OUT_DIR"; (cd "$TN" && node "$1.js") > "$OUT/$PHASE/$1.txt" 2>&1; local rc=$?; [ $rc = 0 ] || tail -12 "$OUT/$PHASE/$1.txt"; record "$1" $rc; }
# smoke (V5) and smoke-v81 expect to run before newer sets exist, so they run once, below; V6 has V5's rules, smoke-v81-pools covers V8.1
relay() { # the server's relayer as a service, and a withdrawal through it
  local log="$OUT/$PHASE/relayer.txt"; (cd ../../testnet/relayer && export RELAYER_KEY_FILE=$OUT/secret/relayer.key L3_RPC=$RPC LATHEON_JSON=$OUT/deployed/latheon-deployments.json PORT=8090; node relayer.js init && node relayer.js fund 50) > "$log" 2>&1
  (cd ../../testnet/relayer && RELAYER_KEY_FILE=$OUT/secret/relayer.key L3_RPC=$RPC LATHEON_JSON=$OUT/deployed/latheon-deployments.json PORT=8090 exec node relayer.js serve) >> "$log" 2>&1 & local pid=$!
  for _ in $(seq 1 30); do curl -s -m 2 http://127.0.0.1:8090/relay/api/status | grep -q '"enabled":true' && break; sleep 1; done
  DEPLOYED=$OUT/deployed RELAY_URL=http://127.0.0.1:8090/relay/api node relay-check.mjs >> "$log" 2>&1; local rc=$?; grep 'PASS\|FAIL' "$log"; [ $rc = 0 ] || tail -15 "$log"; kill $pid; record "a withdrawal through the relayer" $rc; }
today() { mkdir -p "$OUT/$PHASE"; for s in smoke-v6 smoke-v7 smoke-v8 smoke-v81-pools; do server $s; done; cp "$OUT"/deployed/latheon-smoke*.json "$OUT/$PHASE/" 2>/dev/null; }

say "1. a chain as ours: $OLD, ArbOS 51"; PHASE=51-old-node; mkdir -p "$OUT/$PHASE"
config "$CFG"; chmod -R a+rX "$CFG"; init "$OLD" $VOLUME > "$OUT/init.txt" 2>&1 || { tail -20 "$OUT/init.txt"; exit 1; }
start "$OLD" || exit 1; WANT=51 step expect
for s in deploy smoke deploy-v6 deploy-v7 deploy-v8 deploy-v81 smoke-v81 deploy-v81-pools; do server $s; done; today; step before

say "2. only the node is new: $NEW"; PHASE=51-new-node; stop; docker volume create rehearsal-copy > /dev/null; docker run --rm -u 0 -v $VOLUME:/a:ro -v rehearsal-copy:/b --entrypoint cp "$OLD" -a /a/. /b/
start "$NEW" || exit 1; WANT=51 step expect; today
stop; PHASE=way-back; start "$NEW" rehearsal-copy && WANT=51 step expect; stop; if start "$OLD" rehearsal-copy; then record "the old node starts again on data the new node has written" 0; WANT=51 step expect; else record "the old node starts again on data the new node has written" 1; fi; stop

say "3. ArbOS 51 -> 61"; PHASE=61-new-node; start "$NEW" || exit 1; step upgrade; WANT=61 step expect; step after; today; relay; step program
stop; start "$NEW" || exit 1; PHASE=61-restart; WANT=61 step expect; step table

say "4. V9 on ArbOS 61"; PHASE=v9
# The new node refuses to try an activation in eth_estimateGas unless told otherwise. V9's test scripts estimate; a deployment sends a fixed limit, as steps.mjs does.
stop; start "$NEW" $VOLUME --execution.stylus-target.allow-offchain-activation || exit 1
v9() { (cd "$LATHEON" && sudo --preserve-env=PATH,NODE_PATH env PATH="$PATH" NODE_PATH="$LATHEON/test/native-v8/node_modules" RPC=$RPC WARP=1 node "pq/sdk/test/$1.mjs" "$OUT/$1.jsonl") > "$OUT/$1.txt" 2>&1; local rc=$?; [ $rc = 0 ] || tail -15 "$OUT/$1.txt"; record "$1.mjs" $rc "$(tail -1 "$OUT/$1.txt" | cut -c1-200)"; }
v9 e2e-move; v9 e2e-v9; v9 e2e-pay-relayer
stop; rm -rf "$OUT/secret" "$OUT/before.json" "$OUT/cfg"; say "result"; node -e '
  const r=require("fs").readFileSync(process.argv[1]+"/checks.jsonl","utf8").trim().split("\n").map(JSON.parse),c=r.filter(x=>x.check),f=c.filter(x=>!x.ok);console.log(`${c.length-f.length} passed, ${f.length} failed`);for(const x of f)console.log("FAIL "+x.phase+": "+x.check+" "+x.detail)' "$OUT"
exit $bad
