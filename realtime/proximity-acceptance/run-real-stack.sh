#!/usr/bin/env bash
set -euo pipefail
# A fresh disposable cloud stack. Never open Erwin's PC or the parallel agent's PG data.
root=$(cd "$(dirname "$0")/../.." && pwd)
workspace=$(dirname "$root")
services="$workspace/proximity-full-stack-$(date +%s)-$$"
mkdir -p "$services"/traccar/{data,logs,override}
cp -a "$workspace/adaptive-services/traccar/conf" "$services/traccar/conf"
for part in lib schema templates web; do ln -s "$workspace/adaptive-services/traccar/$part" "$services/traccar/$part"; done
export LD_LIBRARY_PATH="$workspace/aptlocal/runtime/usr/lib/x86_64-linux-gnu"
export PATH="$workspace/aptlocal/runtime/usr/lib/postgresql/17/bin:$workspace/aptlocal/runtime/usr/bin:$PATH"
initdb -D "$services/pg" -U postgres -A trust --no-locale -E UTF8 > "$services/init.log"
pg_ctl -D "$services/pg" -l "$services/pg.log" -o "-h 127.0.0.1 -p 15438 -c unix_socket_directories=" start
redis-server --bind 127.0.0.1 --protected-mode yes --port 16388 --save "" --appendonly no --dir "$services" --pidfile "$services/redis.pid" --logfile "$services/redis.log" --daemonize yes
cleanup(){ if [[ -n "${traccar:-}" ]]; then kill "$traccar" 2>/dev/null || true; fi; pg_ctl -D "$services/pg" stop -m fast || true; redis-cli -p 16388 SHUTDOWN NOSAVE || true; }
trap cleanup EXIT
createdb -h 127.0.0.1 -p 15438 -U postgres -E UTF8 -T template0 valryde_test
export DATABASE_URL=postgresql://postgres@127.0.0.1:15438/valryde_test TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:15438/valryde_test DATABASE_SCHEMA=dbo DATABASE_SSL=false JWT_SECRET=fixture-local-1234567890123456789012345678901234567890 EMAIL_DELIVERY_MODE=disabled TEST_REDIS_URL=redis://127.0.0.1:16388 CONFIRM_VALRYDE_PAIRED_SMOKE=yes VALRYDE_BRIDGE_CHECKOUT="${PROXIMITY_BRIDGE_DIR:-$workspace/adaptive-bridge}" VALRYDE_API_CHECKOUT="${PROXIMITY_API_DIR:-$workspace/adaptive-api}"
export PROXIMITY_RESULTS="$services/results.json"
cd "$VALRYDE_API_CHECKOUT"
node --import tsx src/db/migrate.ts
timeout=${PROXIMITY_TRACCAR_STATUS_TIMEOUT:-600}
[[ "$timeout" =~ ^[0-9]+$ ]]
sed -e 's#./data/adaptive#./data/simulator#' -e "s#</properties>#<entry key='status.timeout'>$timeout</entry></properties>#" "$workspace/adaptive-services/traccar/conf/adaptive.xml" > "$services/traccar/simulator.xml"
grep -F "<entry key='status.timeout'>$timeout</entry>" "$services/traccar/simulator.xml"
cd "$services/traccar"
java -jar "$workspace/adaptive-services/traccar/tracker-server.jar" "$services/traccar/simulator.xml" > "$services/traccar.log" 2>&1 &
traccar=$!
for i in $(seq 1 60); do if curl -fsS http://127.0.0.1:18082/api/server >/dev/null 2>&1; then break; fi; sleep 1; done
curl -fsS http://127.0.0.1:18082/api/server >/dev/null
cd "$VALRYDE_API_CHECKOUT"
node --import tsx "$root/realtime/proximity-acceptance/real-stack-suite.mjs"
echo "Evidence: $PROXIMITY_RESULTS"
