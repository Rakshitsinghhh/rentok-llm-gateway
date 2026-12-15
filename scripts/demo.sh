#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DEMO_KEY_FILE="$ROOT_DIR/.env.demo.local"

info() {
  printf '[INFO] %s\n' "$1"
}

die() {
  printf '[ERROR] %s\n' "$1" >&2
  exit 1
}

cd "$ROOT_DIR"

if [ "${NODE_ENV:-}" = "production" ]; then
  die "scripts/demo.sh is strictly for local non-production evaluation."
fi

info "Running setup assistant in credential-free demo mode..."
"$SCRIPT_DIR/setup.sh" --demo

PORT_VAL="$(node -e '
const fs = require("node:fs");
const lines = fs.readFileSync(".env", "utf8").split(/\r?\n/);
let port = "3000";
for (const l of lines) {
  const m = /^PORT=(.*)$/.exec(l.trim());
  if (m && m[1].trim()) port = m[1].trim();
}
console.log(port);
')"

if ! node -e '
const net = require("node:net");
const port = Number(process.argv[1]);
const srv = net.createServer();
srv.once("error", () => process.exit(1));
srv.once("listening", () => { srv.close(() => process.exit(0)); });
srv.listen(port, "0.0.0.0");
' "$PORT_VAL" 2>/dev/null; then
  die "Port $PORT_VAL is already in use. Stop the conflicting process or change PORT in .env."
fi

# Reuse an active local-demo virtual key if stored in .env.demo.local and still has budget,
# avoiding duplicate key creation across repeated demo runs.
REUSED_KEY=""
REMAINING_DEMO=""
if [ -f "$DEMO_KEY_FILE" ]; then
  chmod 600 "$DEMO_KEY_FILE"
  CHECK_RESULT="$(node -e '
const fs = require("node:fs");
const { Client } = require("pg");

async function run() {
  const envLines = fs.readFileSync(".env", "utf8").split(/\r?\n/);
  let dbUrl = "";
  for (const l of envLines) {
    const m = /^DATABASE_URL=(.*)$/.exec(l.trim());
    if (m) dbUrl = m[1].trim();
  }
  const demoRaw = fs.readFileSync(process.argv[1], "utf8");
  const idMatch = /^DEMO_KEY_ID=(.+)$/m.exec(demoRaw);
  const keyMatch = /^DEMO_KEY=(.+)$/m.exec(demoRaw);
  if (!dbUrl || !idMatch || !keyMatch) {
    console.log("MISSING");
    return;
  }
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const res = await client.query(
      "SELECT active, request_limit, requests_admitted FROM virtual_keys WHERE id = $1 LIMIT 1",
      [idMatch[1].trim()],
    );
    const row = res.rows[0];
    if (row && row.active && row.requests_admitted < row.request_limit) {
      console.log(`REUSE:${row.request_limit - row.requests_admitted}`);
    } else {
      console.log("EXHAUSTED_OR_INACTIVE");
    }
  } finally {
    await client.end();
  }
}
run().catch(() => console.log("MISSING"));
' "$DEMO_KEY_FILE")"

  if [[ "$CHECK_RESULT" == REUSE:* ]]; then
    REMAINING_DEMO="${CHECK_RESULT#REUSE:}"
    REUSED_KEY="$(sed -n 's/^DEMO_KEY=//p' "$DEMO_KEY_FILE" | head -n 1)"
    info "Reusing active local demo key from .env.demo.local (remaining allowance: $REMAINING_DEMO)."
  fi
fi

if [ -z "$REUSED_KEY" ]; then
  info "Creating local demo virtual key (limit: 20 requests)..."
  CREATED_JSON="$(npm run --silent keys:create -- --name local-demo --limit 20)"
  DEMO_KEY_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$CREATED_JSON")"
  REUSED_KEY="$(node -e 'console.log(JSON.parse(process.argv[1]).key)' "$CREATED_JSON")"
  printf 'DEMO_KEY_ID=%s\nDEMO_KEY=%s\n' "$DEMO_KEY_ID" "$REUSED_KEY" > "$DEMO_KEY_FILE"
  chmod 600 "$DEMO_KEY_FILE"
  REMAINING_DEMO="20"
fi

printf '\n====================================================================\n'
printf '  RentOk Minimal LLM Gateway — Local Demo Mode (No API Key Required)\n'
printf '====================================================================\n'
printf '  Swagger UI:        http://localhost:%s/docs/\n' "$PORT_VAL"
printf '  OpenAPI JSON:      http://localhost:%s/openapi.json\n' "$PORT_VAL"
printf '  Demo Virtual Key:  %s\n' "$REUSED_KEY"
printf '  Remaining Budget:  %s requests (stored in gitignored .env.demo.local)\n' "$REMAINING_DEMO"
printf '\n  Note: Responses are clearly labeled simulated demo outputs ($0.00 external spend);\n'
printf '        authentication, PostgreSQL budgets, and accounting are 100%% real.\n'
printf '\n  Example curl (in another terminal):\n'
printf '    DEMO_KEY=$(sed -n "s/^DEMO_KEY=//p" .env.demo.local)\n'
printf '    curl -sS http://localhost:%s/v1/chat/completions \\\n' "$PORT_VAL"
printf '      -H "Authorization: Bearer $DEMO_KEY" \\\n'
printf '      -H "Content-Type: application/json" \\\n'
printf '      -d '\''{"model":"gateway-chat","messages":[{"role":"user","content":"Explain database transactions."}],"max_tokens":128,"stream":false}'\''\n'
printf '\n  To stop safely while preserving PostgreSQL data:\n'
printf '    Press Ctrl+C to stop the gateway, then run: docker compose stop\n'
printf '====================================================================\n\n'

./node_modules/.bin/tsx src/server.ts
