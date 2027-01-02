#!/usr/bin/env bash
# Before the node image is replaced: does the new image accept this server's own node config and extra arguments, and is there room? Changes nothing on
# the chain and does not touch the running node. Usage: ./upgrade-check.sh [IMAGE]. Prints no keys: the node's own output is thrown away.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
NEW=${1:-offchainlabs/nitro-node:v3.13.0-b72783f} CONF="$PWD/chain/secret/node-config.json"
[ -f "$CONF" ] || { echo "NOT OK: $CONF is missing"; exit 1; }
echo "image now: ${NITRO_IMAGE:?}"; echo "new image: $NEW"
echo "free disk: $(df -h --output=avail / | tail -1 | tr -d ' ')"
VOL=$(docker volume ls -q | grep -x 'latheon-testnet_nitro-data' || true)
[ -z "$VOL" ] || echo "chain data: $(du -sh "$(docker volume inspect -f '{{.Mountpoint}}' "$VOL")" | cut -f1)"
echo "downloading the new image, the chain keeps running ..."; docker pull -q "$NEW" > /dev/null
accepts() {   # $1 image, $2 config; the node reads the config, prints it and leaves, without network and without the chain's data
  # shellcheck disable=SC2086
  timeout 90 docker run --rm --network none -v "$2:/config/node-config.json:ro" "$1" --conf.file /config/node-config.json --execution.rpc.tx-fee-cap=20 ${NITRO_EXTRA_ARGS:-} --conf.dump > /dev/null 2>&1
}
BAD=$(mktemp); trap 'rm -f "$BAD"' EXIT; echo '{"no-such-setting": 1}' > "$BAD"; chmod 644 "$BAD"
if accepts "$NEW" "$BAD"; then echo "NOT OK: this check lets a wrong config pass, so it proves nothing"; exit 1; fi
accepts "$NITRO_IMAGE" "$CONF" || { echo "NOT OK: even the image in use does not pass this check, so it proves nothing"; exit 1; }
accepts "$NEW" "$CONF" || { echo "NOT OK: the new image does not accept this server's config. Do not replace the node"; exit 1; }
echo "OK: the new image accepts this server's config"
