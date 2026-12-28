#!/bin/bash
# The throwaway stack a load test runs against, on the backend's own host.
#   stack.sh up [image]    build it (default: the image prod runs) and fill it
#   stack.sh swap <image>  put another version of the API on the same data
#   stack.sh down          remove everything `up` made
#
# Its own network, database, Stripe stand-in and generated secrets: it never
# reads or writes the staging or prod databases, and it can send no mail.
# It does share their CPU, so it takes a low CPU weight and hard memory caps.
# How to use it, and past results: docs/md/load-test-results.md.
set -euo pipefail
cd "$(dirname "$0")"

LOG="--log-driver json-file --log-opt max-size=20m --log-opt max-file=2"
LOW="--network bench-net --cpu-shares 128"

migrate() {
  docker run --rm $LOW --memory 600m --env-file env "$1" node_modules/.bin/tsx src/db/migrate.ts 2>&1 | tail -1
}

start_api() {
  docker run -d --name bench-be $LOW --memory 900m --memory-swap 900m $LOG --env-file env "$1" >/dev/null
  for _ in $(seq 60); do
    if docker exec bench-be node -e "fetch('http://localhost:4000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
      echo "up: $1"
      return
    fi
    sleep 1
  done
  echo "the API did not come up; see: docker logs bench-be" >&2
  exit 1
}

write_env() {
  local owner app
  owner=$(openssl rand -hex 16)
  app=$(openssl rand -hex 16)
  (umask 077 && cat > env) <<EOF
NODE_ENV=test
APP_ENV=development
PORT=4000
LOG_LEVEL=info
TZ=Asia/Kuala_Lumpur
RUN_JOBS=false
POSTGRES_USER=postgres
POSTGRES_PASSWORD=$owner
POSTGRES_DB=bench
DATABASE_URL=postgres://postgres:$owner@bench-db:5432/bench
DB_APP_PASSWORD=$app
DATABASE_APP_URL=postgres://booking_app:$app@bench-db:5432/bench
IMPERSONATION_SECRET=$(openssl rand -hex 32)
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
BETTER_AUTH_URL=http://bench-be:4000
FRONTEND_URLS=http://*.localhost:3000,http://*.portal.localhost:3001
RESEND_API_KEY=re_bench_unused
STRIPE_API_URL=http://bench-stub:12111
PAYMENT_CREDENTIALS_KEY=$(openssl rand -base64 32)
E2E_STRIPE_SECRET_KEY=sk_test_stripe_stub
EOF
}

# What load.js needs to know about the studio: ids, and the fixture's password.
write_studio() {
  python3 - <<'PY'
import json, subprocess
studio = json.loads(open("studio.txt").read().split("=", 1)[1])
def ids(sql):
    run = subprocess.run(["docker", "exec", "-i", "bench-db", "psql", "-U", "postgres", "-d", "bench", "-At"],
                         input=sql, capture_output=True, text=True, check=True)
    return run.stdout.split()
out = {k: studio[k] for k in ("slug", "urls", "memberPassword")}
out["packageId"] = ids("select id from class_packages where name='E2E five pack'")[0]
out["billing"] = ids("select b.id from client_billing_details b join clients c on c.id=b.client_id"
                     " where c.auth_user_id like 'bench-user-%' order by substring(c.auth_user_id from 12)::int")
out["locationId"] = ids("select location_id from classes limit 1")[0]
out["classes"] = ids("select id from classes where capacity_online=5000 order by starts_at limit 40")
# seed.sql writes the sessions; the API takes a session's token only with its signature.
out["authSecret"] = next(l.strip().split("=", 1)[1] for l in open("env") if l.startswith("BETTER_AUTH_SECRET="))
json.dump(out, open("studio.json", "w"))
print(len(out["billing"]), "members who can sign in and buy,", len(out["classes"]), "classes to rush")
PY
}

case "${1:-}" in
  up)
    image=${2:-$(docker inspect -f '{{.Config.Image}}' booking-be-prod)}
    write_env
    docker network create bench-net >/dev/null
    docker run -d --name bench-db $LOW --memory 700m --memory-swap 700m $LOG --env-file env postgres:16-alpine >/dev/null
    docker run -d --name bench-stub $LOW --memory 128m $LOG -v "$PWD/stripe-stub.mjs:/stub.mjs:ro" "$image" node /stub.mjs >/dev/null
    # Over TCP: the image's first start also answers on the socket, then restarts.
    until docker exec bench-db pg_isready -h 127.0.0.1 -U postgres -d bench >/dev/null 2>&1; do sleep 1; done
    migrate "$image"
    docker run --rm $LOW --memory 700m --env-file env "$image" node_modules/.bin/tsx src/e2e/cli.ts setup 2>&1 | grep -oE 'E2E_STUDIO=.*' > studio.txt
    docker exec -i bench-db psql -U postgres -d bench -q < seed.sql
    write_studio
    start_api "$image"
    ;;
  swap)
    docker rm -f bench-be >/dev/null
    migrate "${2:?which image?}"
    start_api "$2"
    ;;
  down)
    # -v takes the database's anonymous volume with it.
    docker rm -f -v bench-k6 bench-be bench-stub bench-db 2>/dev/null || true
    docker network rm bench-net 2>/dev/null || true
    rm -f env studio.txt studio.json
    ;;
  *)
    sed -n '2,5p' "$0"
    exit 1
    ;;
esac
