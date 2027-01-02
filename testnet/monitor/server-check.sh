#!/usr/bin/env bash
# Server-side check, run by cron on the test-chain server every 10 minutes: can the node read Arbitrum Sepolia and
# post batches? The GitHub monitor (.github/workflows/testnet-monitor.yml) checks the chain from outside and cannot see
# this: on 1-2 December 2026 the parent-chain RPC failed for about a day and nothing noticed, because the chain's own
# RPC kept answering and almost no transactions were made.
#
# Checks:
#   1. nitro and parent-rpc containers are running;
#   2. the parent-chain proxy answers and its latest Arbitrum Sepolia block is fresh (< 5 min old);
#   3. the node log has no burst of parent-chain errors in the last 15 minutes (>= 5 lines);
#   4. no chain block waits for a batch for more than 2 hours (the last "BatchPoster: batch sent ... to=N" in the
#      node log against the latest block; the node's "safe" tag lags posted batches, so it is not used).
# Usage (from testnet/):
#   ./monitor/server-check.sh            # print the checks, send nothing
#   ./monitor/server-check.sh --alert    # cron mode: Telegram on a new or changed problem, a reminder every 2 hours
#                                        # while it lasts, one message when it is fixed; one log line per run
#   ./monitor/server-check.sh --test     # send the current result to Telegram once (to see that alerts arrive)
# Telegram: TG_BOT_TOKEN and TG_CHAT_ID from .env (the operator bot's chat). The token is never printed.
set -uo pipefail
cd "$(dirname "$0")/.."
MODE=${1:-}
STATE=${STATE_DIR:-$HOME/.latheon-server-check}; mkdir -p "$STATE"
PROXY=${PROXY_URL:-http://127.0.0.1:4100/main/evm/421614}
L3=${L3_URL:-http://127.0.0.1:8449}
now=$(date +%s)
problems=""; lines=""
bad() { problems="${problems}• $*"$'\n'; lines="${lines}PROBLEM: $*"$'\n'; }
ok() { lines="${lines}ok: $*"$'\n'; }
rpc() { curl -s -m 20 -X POST -H 'content-type: application/json' --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":$3}" "$1"; }

# 1. containers
running=$(docker compose ps --status running --services 2>/dev/null)
for s in nitro parent-rpc; do
  if printf '%s\n' "$running" | grep -qx "$s"; then ok "$s running"; else bad "контейнер $s не запущен (docker compose ps)"; fi
done

# V9's relayer must look at its payments every minute: a challenge that nobody answers for 18 hours costs its stake
if [ -f v9/out/latheon-deployments-v9.json ]; then
  ago=$(docker compose exec -T relayer-v9 node -e 'fetch("http://127.0.0.1:8091/relay9/api/status").then((r) => r.json()).then((s) => console.log(s.enabled ? s.settledSecondsAgo : -1)).catch(() => {})' 2>/dev/null | tr -dc '0-9-')
  if [ -z "$ago" ]; then bad "релейер V9 не отвечает (docker compose logs --since 30m relayer-v9)"
  elif [ "$ago" -lt 0 ]; then bad "релейер V9 не готов или у него кончились LTH на газ (./v9-cmd.sh relayer-status)"
  elif [ "$ago" -gt 1800 ]; then bad "релейер V9 не проверял свои выплаты уже $((ago / 60)) мин (docker compose logs --since 1h relayer-v9)"
  else ok "V9's relayer looked at its payments ${ago}s ago"; fi
fi

# 2. proxy and parent-chain head
ts=$(rpc "$PROXY" eth_getBlockByNumber '["latest",false]' | jq -r '.result.timestamp // empty' 2>/dev/null)
if [ -z "$ts" ]; then
  bad "прокси RPC Arbitrum Sepolia не отвечает (docker compose logs --since 15m parent-rpc)"
else
  age=$(( now - ts ))
  if [ "$age" -gt 300 ]; then bad "прокси отдаёт устаревший блок Arbitrum Sepolia ($((age / 60)) мин)"; else ok "parent head ${age}s old"; fi
fi

# 3. parent-chain errors in the node log
n=$(docker compose logs --since 15m nitro 2>/dev/null | grep -cE "couldn't read L1|Could not get latest header|error reading inbox|error posting batch|429 Too Many")
if [ "${n:-0}" -ge 5 ]; then bad "в логе узла $n ошибок чтения родительской сети за 15 мин (docker compose logs --since 15m nitro)"; else ok "node log: ${n:-0} parent errors in 15 min"; fi

# 4. blocks waiting for a batch
latest=$(rpc "$L3" eth_blockNumber '[]' | jq -r '.result // empty' 2>/dev/null)
posted=$(docker compose logs nitro 2>/dev/null | grep 'BatchPoster: batch sent' | tail -1 | sed -nE 's/.* to=([0-9]+).*/\1/p')
if [ -z "$latest" ]; then
  bad "RPC узла не отвечает ($L3)"
elif [ -z "$posted" ]; then
  ok "no 'batch sent' line in the node log (log rotated or node just started), batch check skipped"
elif [ $((latest)) -gt "$posted" ]; then
  first=$(( posted + 1 ))
  bts=$(rpc "$L3" eth_getBlockByNumber "[\"$(printf '0x%x' "$first")\",false]" | jq -r '.result.timestamp // empty' 2>/dev/null)
  if [ -n "$bts" ] && [ $(( now - bts )) -gt 7200 ]; then
    bad "блоки $first–$((latest)) не отправлены в Arbitrum Sepolia уже $(( (now - bts) / 3600 )) ч (пакеты не уходят)"
  else ok "blocks $first-$((latest)) waiting for a batch for less than 2 h"; fi
else ok "all blocks batched (latest $((latest)), last batch to $posted)"; fi

# Output and alert
[ -n "$problems" ] && status=fail || status=ok
if [ "$MODE" != --alert ]; then printf '%s' "$lines"; echo "status: $status"; fi
[ "$MODE" = --alert ] || [ "$MODE" = --test ] || exit $([ "$status" = ok ] && echo 0 || echo 1)

prev=$(cat "$STATE/status" 2>/dev/null || echo ok)
prev_problems=$(cat "$STATE/problems" 2>/dev/null || true)
last_sent=$(cat "$STATE/last_sent" 2>/dev/null || echo 0)
when=$(TZ=Europe/Moscow date '+%d.%m %H:%M МСК')
text=""
if [ "$status" = fail ]; then
  if [ "$prev" != fail ] || [ "$problems" != "$prev_problems" ]; then
    text=$(printf '🔴 Latheon testnet (сервер): проблема\n\n%s\n%s' "$problems" "$when")
  elif [ $(( now - last_sent )) -ge 7200 ]; then
    text=$(printf '🔴 Latheon testnet (сервер): проблема всё ещё есть\n\n%s\n%s' "$problems" "$when")
  fi
elif [ "$prev" = fail ]; then
  text=$(printf '🟢 Latheon testnet (сервер): узел снова читает Arbitrum Sepolia и отправляет пакеты\n\n%s' "$when")
fi
if [ "$MODE" = --test ] && [ -z "$text" ]; then
  [ "$status" = ok ] && text=$(printf '✅ Latheon testnet (сервер): проверка работает, всё в порядке\n\n%s' "$when") \
                     || text=$(printf '🔴 Latheon testnet (сервер): проблема (проверка)\n\n%s\n%s' "$problems" "$when")
fi
sent=no
if [ -n "$text" ]; then
  token=$(grep -E '^TG_BOT_TOKEN=' .env 2>/dev/null | head -1 | cut -d= -f2-)
  chat=$(grep -E '^TG_CHAT_ID=' .env 2>/dev/null | head -1 | cut -d= -f2-)
  if [ -n "$token" ] && [ -n "$chat" ]; then
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "https://api.telegram.org/bot${token}/sendMessage" \
      --data-urlencode "chat_id=${chat}" --data-urlencode "text=${text}" --data-urlencode "disable_web_page_preview=true")
    sent="telegram HTTP $code"; echo "$now" > "$STATE/last_sent"
  else sent="TG_BOT_TOKEN or TG_CHAT_ID missing in .env"; fi
  unset token chat
fi
echo "$status" > "$STATE/status"; printf '%s' "$problems" > "$STATE/problems"
[ "$MODE" = --alert ] && echo "$(date -u '+%F %T') $status sent=$sent $(printf '%s' "$problems" | tr '\n' ' ')"
[ "$MODE" = --test ] && echo "sent: $sent"
exit 0
