#!/usr/bin/env bash
# V9 (post-quantum hybrid) on the test chain, from this server: ./v9-cmd.sh COMMAND
#   plan                     what an installation would do; reads only, needs no key
#   deploy                   installs the contracts next to V8 and V8.1 and puts a first note into every pool (66,666 LTH, which stay there); can be run again
#   relayer-init             creates the key of V9's own relayer
#   relayer-plan             what its vaults and stakes need; reads only
#   relayer-fund [AMOUNT]    sends LTH from the deployer to it, as much as the plan says
#   relayer-setup            registers it in the ten pools and fills vaults and stakes; can be run again
#   relayer-status           its money, and what is still locked for 18 hours
#   relayer-unfund           takes everything that is free back out of the pools
#   guests [COUNT]           test wallets for visitors: COUNT (1000) private notes of 1000 LTH in all; can be run again
#   smoke                    a deposit, a payment, a refund, withdrawals and moves from V8 with real proofs, about 200 LTH
#                            (V9_SMOKE_BIG=1: also 50,000 LTH in and back to the deployer through the relayer)
# deploy, relayer-fund, guests and smoke ask for the deployer key without echo unless DEPLOYER_KEY is set. Nothing of V8, V8.1 or Latheon Pay is changed.
# Secrets: v9/secret/deploy (keys of the first and of test notes), v9/secret/relayer. Result: v9/out/latheon-deployments-v9.json.
set -euo pipefail
cd "$(dirname "$0")"
C="${1:-}"
case "$C" in
  plan) RUN="deploy.mjs plan" ;; deploy) RUN="deploy.mjs" ;; smoke) RUN="smoke.mjs" ;; guests) RUN="guests.mjs ${2:-1000}" ;;
  relayer-init|relayer-plan|relayer-status|relayer-setup|relayer-unfund) RUN="relayer.mjs ${C#relayer-}" ;; relayer-fund) RUN="relayer.mjs fund ${2:-}" ;;
  *) grep '^#   ' "$0" | cut -c5-; exit 2 ;;
esac
set -a; . ./.env; set +a
case "$C" in deploy|smoke|guests|relayer-fund)
  if [ -z "${DEPLOYER_KEY:-}" ]; then read -r -s -p "Deployer private key (input hidden): " DEPLOYER_KEY; echo; export DEPLOYER_KEY; fi
  [ -n "$DEPLOYER_KEY" ] || { echo "DEPLOYER_KEY is empty"; exit 1; } ;;
*) unset DEPLOYER_KEY ;; esac
mkdir -p v9/secret/deploy v9/secret/relayer v9/out && chmod 700 v9/secret/deploy v9/secret/relayer && chown 1000:1000 v9/secret/relayer
# The commands of the relayer run as the service does and see only its own secrets; those of the deployer see only theirs.
case "$C" in relayer-*) WHO=1000:1000; SECRET=v9/secret/relayer ;; *) WHO=0; SECRET=v9/secret/deploy ;; esac
EXTRA=(); [ "$C" = guests ] && EXTRA=(-v "$PWD/v9/secret/relayer:/guest" -e GUEST_FILE=/guest/guests.json)   # the relayer gives these keys out
# shellcheck disable=SC2086
docker run --rm --network host -u "$WHO" ${V9_DOCKER_ARGS:-} -e DEPLOYER_KEY -e DEPLOYER_ADDRESS -e L3_RPC=http://127.0.0.1:8449 -e V9_VAULT -e V9_STAKE -e V9_GAS -e V9_SMOKE_BIG \
  -e RELAY9_URL="https://${EXPLORER_HOST}/relay9/api" -e STATE_DIR=/secret -e RELAYER_KEY_FILE=/secret/relayer.key -e CIRCUIT_CACHE=/secret/circuits -e OUT_DIR=/out -e OLD_DIR=/old \
  -v "$PWD/v9:/v9:ro" -v "$PWD/$SECRET:/secret" -v "$PWD/v9/out:/out" -v "$PWD/latheon/out:/old:ro" "${EXTRA[@]}" -w /tmp node:22-bookworm-slim \
  sh -c 'mkdir -p /tmp/app && cd /v9 && cp -r package.json package-lock.json lib.mjs deploy.mjs relayer.mjs smoke.mjs guests.mjs vendor /tmp/app/ && cd /tmp/app && { npm ci --omit=dev --no-audit --no-fund --cache /tmp/npm >/tmp/npm.log 2>&1 || { echo "npm ci failed:"; tail -20 /tmp/npm.log; exit 1; }; } && exec node "$@"' v9 $RUN
