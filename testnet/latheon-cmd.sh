#!/usr/bin/env bash
# Latheon contracts on the test chain, run in a Node container on the server: ./latheon-cmd.sh deploy|smoke|deploy-v6|smoke-v6|deploy-v7|smoke-v7|deploy-v8|smoke-v8|deploy-v81|smoke-v81|deploy-v81-pools|smoke-v81-pools|mark-legacy
#   deploy  Poseidon, verifiers, four native-coin V5 pools, native router; every link checked, real proofs against both verifiers
#   smoke   router deposit of 11 LTH, withdrawMany of 2 notes with real proofs to an empty address, invariants, disclosure
#   deploy-v6  V6 next to V5: verifier V4, four 20-level native pools, V6 router; listed first in the public entry
#   smoke-v6   the same smoke on V6 with a relayer fee bound into the proofs, plus a 23-note deposit for gas
#   deploy-v7  V7 next to V5/V6: verifier V5, the withdraw_v5 fix (pathIndices constrained to a bit); supersedes V6
#   smoke-v7   the same smoke on V7
#   deploy-v8  V8 next to the older sets: verifiers V6, disclose V2, disclose link, a timelock guardian (V8_GUARDIAN=timelock|none,
#              V8_TIMELOCK_DELAY seconds, default 86400), four V8 pools, V8 router; written to latheon/out/latheon-deployments-v8.json
#              (the demo entry is not changed until the demo supports V8)
#   smoke-v8   router deposit, a direct withdrawal, withdrawMany that skips it, fees and payment references in the proofs,
#              23-note deposit, disclose_v2 and disclose_link verified on chain
#   deploy-v81 V8.1 next to V8: verifiers V7 (withdraw_v7) and disclose link V2, four V8.1 pools (duplicate guard, fixed ctx),
#              a V8 router over them; guardian the V8 timelock (V81_GUARDIAN=v8|none); written to
#              latheon/out/latheon-deployments-v81.json (the demo entry is not changed)
#   smoke-v81  smoke-v8's steps on V8.1 plus a refused duplicate commitment; the 23-note deposit's notes are kept in secret/
#   deploy-v81-pools  larger V8.1 set: new pools (default 10000 5000 1000 500 100 50 10 5 1 LTH, V81_DENOMS), a router over all of them
#              and the QR pay router V3; the pools already deployed stay; rewrites latheon/out/latheon-deployments-v81.json
#   smoke-v81-pools   a QR payment with change, then one note through every pool and back (needs 16,716 LTH for a minute; SMOKE_BIG=no skips it)
#   guest-deposits    private notes for test wallets that visitors of Latheon Pay get (GUEST_COUNT 1000 of GUEST_LTH 1000 LTH); goes on where
#              it stopped; the seed of all keys is relayer/secret/guests.json
#   mark-legacy  marks every pool and router before V7 as frozen and forgeable in latheon/out/latheon-deployments.json (no key)
# Asks for the deployer key without echo unless DEPLOYER_KEY is set. Uses the node's local RPC (127.0.0.1:8449).
# Public result: latheon/out/latheon-deployments.json (goes into demo/deployments.json); latheon/secret/ stays private.
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in deploy|smoke|deploy-v6|smoke-v6|deploy-v7|smoke-v7|deploy-v8|smoke-v8|deploy-v81|smoke-v81|deploy-v81-pools|smoke-v81-pools|guest-deposits|mark-legacy) ;; *) echo "usage: $0 deploy|smoke|deploy-v6|smoke-v6|deploy-v7|smoke-v7|deploy-v8|smoke-v8|deploy-v81|smoke-v81|deploy-v81-pools|smoke-v81-pools|guest-deposits|mark-legacy"; exit 2 ;; esac
if [ "$1" = mark-legacy ]; then
  exec docker run --rm -u 0 -v "$PWD/latheon:/latheon" -w /latheon node:22-bookworm-slim node mark-legacy.js
fi
set -a; . ./.env; set +a
if [ -z "${DEPLOYER_KEY:-}" ]; then
  read -r -s -p "Deployer private key (input hidden): " DEPLOYER_KEY; echo
  export DEPLOYER_KEY
fi
mkdir -p latheon/secret latheon/out relayer/secret && chmod 700 latheon/secret relayer/secret && chown 1000:1000 relayer/secret
docker run --rm --network host -u 0 \
  -e DEPLOYER_KEY -e L3_RPC=http://127.0.0.1:8449 -e V8_GUARDIAN -e V8_TIMELOCK_DELAY -e V81_GUARDIAN -e V81_DENOMS -e SMOKE_BIG -e GUEST_COUNT -e GUEST_LTH \
  -e PUBLIC_RPC="https://${RPC_HOST}" -e EXPLORER_URL="https://${EXPLORER_HOST}" \
  -e STATE_DIR=/latheon/secret -e OUT_DIR=/latheon/out -e CIRCUIT_CACHE=/latheon/secret/circuits \
  -v "$PWD/latheon:/latheon" -v "$PWD/relayer/secret:/guest" -w /latheon node:22-bookworm-slim \
  sh -c 'npm ci --omit=dev --no-audit --no-fund >/tmp/npm.log 2>&1 || { echo "npm ci failed:"; tail -20 /tmp/npm.log; exit 1; }; node "$0.js"' "$1"
