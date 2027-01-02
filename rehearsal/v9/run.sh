#!/usr/bin/env bash
# V9's installation as it will be done on the server, on a LOCAL chain of this computer: the server's node image and ArbOS 61, the server's own commands
# (latheon-cmd.sh for V8 and V8.1, v9-cmd.sh), its relayer service and its HTTPS proxy. Free, no secrets, no public network. Needs docker, compose, Node 22.
# Results in $OUT. README.md in testnet/v9 says what was found.
set -uo pipefail
cd "$(dirname "$0")"; OUT=${OUT:-$PWD/out}; export OUT; CFG=$OUT/cfg; mkdir -p "$CFG"; chmod 755 "$OUT" "$CFG"; . ../arbos61/node.sh; . <(grep '^NITRO_IMAGE=' ../../testnet/.env.example)
RPC=http://127.0.0.1:8449; export L3_RPC=$RPC DEPLOYER_KEY=$KEY V8_TIMELOCK_DELAY=60 SMOKE_BIG=no V9_SMOKE_BIG=1 V9_DOCKER_ARGS="--add-host explorer.localhost:127.0.0.1 -e NODE_TLS_REJECT_UNAUTHORIZED=0 -e NODE_NO_WARNINGS=1"; bad=0
T=$(cd ../../testnet && pwd); say() { echo; echo "======== $*"; }
ok() { local name=$1; shift; "$@" > "$OUT/last.txt" 2>&1; local rc=$?; { echo "=== $name"; cat "$OUT/last.txt"; } >> "$OUT/log.txt"; if [ $rc = 0 ]; then echo "PASS $name" | tee -a "$OUT/checks.txt"; else echo "FAIL $name" | tee -a "$OUT/checks.txt"; tail -25 "$OUT/last.txt"; bad=1; fi; return $rc; }
no() { local name=$1 want=$2; shift 2; if "$@" > "$OUT/last.txt" 2>&1 || ! grep -q "$want" "$OUT/last.txt"; then echo "FAIL $name" | tee -a "$OUT/checks.txt"; tail -5 "$OUT/last.txt"; bad=1; else echo "PASS $name: $(grep "$want" "$OUT/last.txt" | cut -c1-160)" | tee -a "$OUT/checks.txt"; fi; }   # refused, and for the reason expected
v9() { (cd "$T" && ./v9-cmd.sh "$@"); }; old() { (cd "$T" && ./latheon-cmd.sh "$1"); }; ask() { curl -sk --resolve explorer.localhost:443:127.0.0.1 "https://explorer.localhost/relay9/api$1" "${@:2}"; }

trap stop EXIT; say "a chain like ours"; cp "$T/.env.example" "$T/.env"; sed -i 's|^RPC_HOST=.*|RPC_HOST=rpc.localhost|; s|^EXPLORER_HOST=.*|EXPLORER_HOST=explorer.localhost|; s|^TLS_LINE=.*|TLS_LINE="tls internal"|' "$T/.env"
config "$CFG"; chmod -R a+rX "$CFG"; init "$NITRO_IMAGE" $VOLUME > "$OUT/init.txt" 2>&1 || { tail -20 "$OUT/init.txt"; exit 1; }
FLAG=$(sed -n "s/.*node-config.json \(--execution.rpc.tx-fee-cap=[0-9]*\) .*/\1/p" "$T/docker-compose.yml"); [ -n "$FLAG" ] || { echo "no fee cap in docker-compose.yml"; exit 1; }   # the server's own
node_() { start "$NITRO_IMAGE" $VOLUME --http.addr=0.0.0.0 --http.port=8449 --http.vhosts='*' "$@"; }; node_ || exit 1
for s in deploy deploy-v8 deploy-v81 deploy-v81-pools; do ok "$s" old $s || exit 1; done
no "V9 is refused before ArbOS 61" "runs ArbOS 51" v9 plan
ok "ArbOS 61 and the prices of the test chain" node chain.mjs || exit 1
no "without the cap in docker-compose.yml a dear transaction is refused" "exceeds the configured cap" node chain.mjs costly; stop; node_ "$FLAG" || exit 1; ok "with it the same transaction goes through" node chain.mjs costly

say "V9's contracts"; ok "plan, without a key" env -u DEPLOYER_KEY DEPLOYER_ADDRESS=$OWNER "$T/v9-cmd.sh" plan; tail -3 "$OUT/last.txt"
# stopped in the middle, as a lost connection would do it, then run again
v9 deploy > "$OUT/stopped.txt" 2>&1 & for _ in $(seq 1 900); do grep -q 'pool-500:' "$OUT/stopped.txt" && break; sleep 0.1; done; docker ps -q --filter ancestor=node:22-bookworm-slim | xargs -r docker kill > /dev/null; wait $! 2>/dev/null; echo "stopped after:"; tail -3 "$OUT/stopped.txt"; if grep -q 'pool-500:' "$OUT/stopped.txt" && ! grep -q 'mover:' "$OUT/stopped.txt"; then echo "PASS it was stopped in the middle" | tee -a "$OUT/checks.txt"; else echo "FAIL it was stopped in the middle" | tee -a "$OUT/checks.txt"; bad=1; fi
ok "deploy, continued after it was stopped" v9 deploy || exit 1; cat "$OUT/last.txt"; cp "$T/v9/out/latheon-deployments-v9.json" "$OUT/"
ok "deploy again changes nothing" v9 deploy; cmp "$T/v9/out/latheon-deployments-v9.json" "$OUT/latheon-deployments-v9.json" && echo "PASS the same result" | tee -a "$OUT/checks.txt" || bad=1

say "its relayer"; (cd "$T" && docker compose build -q caddy) > "$OUT/caddy.txt" 2>&1 || { tail "$OUT/caddy.txt"; bad=1; }
compose() { (cd "$T" && docker compose -f docker-compose.yml -f ../rehearsal/v9/compose.yml "$@"); }
sudo ss -ltnp "( sport = :443 or sport = :80 )" | tee "$OUT/ports.txt"; for _ in 1 2 3; do compose up -d --no-deps caddy > /dev/null 2>&1 && break; sleep 10; done   # a runner once had the port taken for a moment
ok "relayer-v9 and the proxy start before there is a key" compose up -d --no-deps relayer-v9 caddy; for _ in $(seq 1 40); do ask /status | grep -q enabled && break; sleep 2; done; ask /status | tee "$OUT/status-before.json"; echo; grep -q '"enabled":false' "$OUT/status-before.json" && echo "PASS it says that it is not ready" | tee -a "$OUT/checks.txt" || { echo "FAIL it says that it is not ready" | tee -a "$OUT/checks.txt"; bad=1; }
ok "relayer-init" v9 relayer-init; ok "relayer-plan" v9 relayer-plan; cat "$OUT/last.txt"; no "setup without money is refused" "the relayer lacks" v9 relayer-setup; ok "relayer-fund" v9 relayer-fund; ok "relayer-setup" v9 relayer-setup; cat "$OUT/last.txt"
ok "the service restarts with its key" compose restart relayer-v9; for _ in $(seq 1 60); do ask /status | grep -q '"enabled":true' && break; sleep 2; done; ask /status > "$OUT/status.json"; grep -q '"enabled":true' "$OUT/status.json" || { echo "FAIL the relayer is ready" | tee -a "$OUT/checks.txt"; compose logs relayer-v9 | tail -20; bad=1; }
ok "setup again sends nothing more" v9 relayer-plan; grep 'would put' "$OUT/last.txt"; grep -q 'would put 0.0 LTH' "$OUT/last.txt" || bad=1

say "as people would use it"; ok "smoke" v9 smoke; cat "$OUT/last.txt"; cp "$T/v9/out/latheon-smoke-v9.json" "$OUT/" 2>/dev/null
ok "relayer-status" v9 relayer-status; cat "$OUT/last.txt"; grep -q "locked [1-9]" "$OUT/last.txt" && echo "PASS the payments lock stake until they are settled" | tee -a "$OUT/checks.txt" || { echo "FAIL the payments lock stake until they are settled" | tee -a "$OUT/checks.txt"; bad=1; }; (cd "$T" && bash monitor/server-check.sh) > "$OUT/server-check.txt" 2>&1; grep "V9" "$OUT/server-check.txt" && grep -q "^ok: V9" "$OUT/server-check.txt" && echo "PASS the server check sees it" | tee -a "$OUT/checks.txt" || { echo "FAIL the server check sees it" | tee -a "$OUT/checks.txt"; bad=1; }; ok "V8.1 works as before" old smoke-v81-pools
ok "test wallets: 30, then 45" v9 guests 30; ok "test wallets: 15 more" v9 guests 45; cat "$OUT/last.txt"; ok "a visitor's first minute" env RELAY9_URL=https://explorer.localhost/relay9/api NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_NO_WARNINGS=1 OUT_DIR="$T/v9/out" STATE_DIR=/tmp/v9-visitor CIRCUIT_CACHE="$T/v9/secret/deploy/circuits" node visitor.mjs; cat "$OUT/last.txt"
for p in 'a request over the limit' ; do head -c 2600000 /dev/zero | ask /pay -X POST --data-binary @- -o /dev/null -w '%{http_code}\n' > "$OUT/last.txt"; grep -q '413\|400\|502' "$OUT/last.txt" && echo "PASS $p: $(cat "$OUT/last.txt")" | tee -a "$OUT/checks.txt" || { echo "FAIL $p: $(cat "$OUT/last.txt")" | tee -a "$OUT/checks.txt"; bad=1; }; done

say "18 hours later"; compose stop relayer-v9 > /dev/null 2>&1; docker pause $NAME > /dev/null; sudo date -s "@$(( $(date +%s) + 18 * 3600 + 120 ))" > /dev/null; docker unpause $NAME > /dev/null; node -e 'const{ethers}=require("../../testnet/v9/node_modules/ethers");const w=new ethers.Wallet(process.env.KEY,new ethers.JsonRpcProvider(process.env.L3_RPC));w.sendTransaction({to:w.address}).then(t=>t.wait()).then(()=>process.exit(0))'
compose start relayer-v9 > /dev/null 2>&1; for _ in $(seq 1 40); do v9 relayer-status > "$OUT/last.txt" 2>&1; grep -q 'pool\|vault' "$OUT/last.txt" && ! grep -q 'locked [1-9]' "$OUT/last.txt" && break; sleep 5; done; cat "$OUT/last.txt"
if grep -q vault "$OUT/last.txt" && ! grep -q 'locked [1-9]' "$OUT/last.txt"; then echo "PASS the relayer has its money back" | tee -a "$OUT/checks.txt"; else echo "FAIL the relayer has its money back" | tee -a "$OUT/checks.txt"; bad=1; fi
compose logs --no-color relayer-v9 > "$OUT/relayer.txt" 2>&1; compose logs --no-color caddy 2>&1 | tail -40 > "$OUT/caddy-log.txt"; ok "relayer-unfund" v9 relayer-unfund; cat "$OUT/last.txt"
compose down > /dev/null 2>&1; stop; rm -rf "$CFG" "$OUT/last.txt"; say "result"; echo "$(grep -c ^PASS "$OUT/checks.txt") passed, $(grep -c ^FAIL "$OUT/checks.txt") failed"; grep ^FAIL "$OUT/checks.txt"; exit $bad
