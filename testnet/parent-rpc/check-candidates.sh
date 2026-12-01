#!/usr/bin/env bash
# Checks Arbitrum Sepolia RPC endpoints against what the node needs from its parent-chain RPC (read-only, no keys):
#   chain   eth_chainId is 0x66eee (421614)
#   head    eth_blockNumber answers; how far behind the highest head of all candidates (blocks)
#   logs1k  eth_getLogs over 1,000 blocks (the inbox reader asks for ranges like this)
#   logs5k  eth_getLogs over 5,000 blocks
#   final   eth_call at "finalized" (the BoLD validator reads the rollup there at start)
#   burst   30 parallel eth_blockNumber: how many came back without HTTP 429 or an error
#   ms      time of one eth_blockNumber in milliseconds
# Usage:
#   ./parent-rpc/check-candidates.sh                  # the built-in list of public endpoints (no keys)
#   ./parent-rpc/check-candidates.sh URL [URL ...]    # other endpoints; only the host is printed, never the path (keys)
# Needs bash and curl on the host. Sends about 40 requests per endpoint.
set -u

if [ "$#" -gt 0 ]; then
  CANDIDATES=("$@")
else
  CANDIDATES=(
    https://sepolia-rollup.arbitrum.io/rpc
    https://arbitrum-sepolia.drpc.org
    https://arbitrum-sepolia.gateway.tenderly.co
    https://arbitrum-sepolia.api.onfinality.io/public
    https://arbitrum-sepolia.blockpi.network/v1/rpc/public
    https://arbitrum-sepolia-rpc.publicnode.com
  )
fi

# Same probes as README-RU.md: SequencerInbox logs of our chain (fixed range) and a rollup view call at "finalized".
INBOX=0x4D1FdE71BAd635148727694FEa04f24CAf881990
ROLLUP=0xdDcA9a000d2DE69D6C11050B9e8fe90B5e02Bd89
FROM=0x131ea6ef
TO_1K=0x131eaad7
TO_5K=0x131eba77

rpc() { # url json -> body (empty on transport error)
  curl -s -m 20 -X POST -H 'content-type: application/json' --data "$2" "$1" 2>/dev/null
}
ok() { case "$1" in *'"result"'*) echo yes ;; *) echo NO ;; esac; }
host() { echo "$1" | sed -E 's#^(https?://[^/]+).*#\1#'; }
hexblock() { echo "$1" | sed -nE 's/.*"result":"(0x[0-9a-fA-F]+)".*/\1/p'; }

printf '%-48s %-5s %-10s %-6s %-6s %-6s %-6s %s\n' endpoint chain head logs1k logs5k final burst ms
declare -A HEADS
for url in "${CANDIDATES[@]}"; do
  h=$(host "$url")
  chain=$(rpc "$url" '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}')
  case "$chain" in *'"0x66eee"'*) c=yes ;; *) c=NO ;; esac
  t0=$(date +%s%3N)
  bn=$(rpc "$url" '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}')
  t1=$(date +%s%3N)
  hb=$(hexblock "$bn"); head=$([ -n "$hb" ] && echo $((hb)) || echo none)
  HEADS[$h]=$head
  l1=$(ok "$(rpc "$url" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getLogs\",\"params\":[{\"fromBlock\":\"$FROM\",\"toBlock\":\"$TO_1K\",\"address\":\"$INBOX\"}]}")")
  l5=$(ok "$(rpc "$url" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getLogs\",\"params\":[{\"fromBlock\":\"$FROM\",\"toBlock\":\"$TO_5K\",\"address\":\"$INBOX\"}]}")")
  fi=$(ok "$(rpc "$url" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"$ROLLUP\",\"data\":\"0x45e38b64\"},\"finalized\"]}")")
  tmp=$(mktemp -d)
  for i in $(seq 1 30); do
    ( r=$(rpc "$url" '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'); [ "$(ok "$r")" = yes ] && touch "$tmp/$i" ) &
  done
  wait
  burst="$(ls "$tmp" | wc -l)/30"; rm -rf "$tmp"
  printf '%-48s %-5s %-10s %-6s %-6s %-6s %-6s %s\n' "$h" "$c" "$head" "$l1" "$l5" "$fi" "$burst" "$((t1 - t0))"
done

max=0
for h in "${!HEADS[@]}"; do v=${HEADS[$h]}; [ "$v" != none ] && [ "$v" -gt "$max" ] && max=$v; done
echo
echo "Blocks behind the highest head ($max):"
for h in "${!HEADS[@]}"; do v=${HEADS[$h]}; [ "$v" != none ] && echo "  $h: $((max - v))" || echo "  $h: no answer"; done
echo
echo "Usable as a fallback for the node: chain, logs1k, logs5k and final all 'yes'; burst close to 30/30."
