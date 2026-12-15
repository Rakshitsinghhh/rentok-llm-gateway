#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$ROOT_DIR/.env"
ENV_EXAMPLE="$ROOT_DIR/.env.example"

MODE=""

usage() {
  cat <<'EOF'
Usage: ./scripts/setup.sh [--demo | --live]

Modes:
  --demo   Configure credential-free local demo provider (no API key needed).
  --live   Configure live Groq provider (prompts securely or reads GROQ_API_KEY).
  (none)   Interactive prompt when running in a terminal.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --demo)
      [ -z "$MODE" ] || { printf '[ERROR] Specify only one of --demo or --live.\n' >&2; exit 2; }
      MODE="demo"
      shift
      ;;
    --live)
      [ -z "$MODE" ] || { printf '[ERROR] Specify only one of --demo or --live.\n' >&2; exit 2; }
      MODE="live"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf '[ERROR] Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

info() {
  printf '[INFO] %s\n' "$1"
}

die() {
  printf '[ERROR] %s\n' "$1" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command '$1' is not installed. Please install it manually (see SETUP.md)."
}

require_cmd node
require_cmd npm
require_cmd docker

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  die "Node.js >= 22 is required (found $(node -v)). See .nvmrc (Node 24 LTS)."
fi

if ! docker compose version >/dev/null 2>&1; then
  die "'docker compose' (Compose v2) is required. Please enable Docker Compose v2."
fi

if ! docker info >/dev/null 2>&1; then
  die "Docker daemon is not running or not reachable. Start Docker Desktop / Docker Engine and retry."
fi

cd "$ROOT_DIR"

if [ -z "$MODE" ]; then
  if [ -t 0 ]; then
    printf '\nSelect local setup mode:\n'
    printf '  1) Demo mode (recommended for quick evaluation — no provider API key required)\n'
    printf '  2) Live Groq mode (use your own Groq API key)\n'
    read -rp 'Choice [1/2]: ' CHOICE
    case "${CHOICE:-1}" in
      1|demo) MODE="demo" ;;
      2|live) MODE="live" ;;
      *) die "Invalid selection '$CHOICE'. Run with --demo or --live." ;;
    esac
  else
    die "Non-interactive execution requires --demo or --live."
  fi
fi

if [ "${NODE_ENV:-}" = "production" ]; then
  die "Local setup cannot run when effective NODE_ENV=production."
fi

if [ -n "${DATABASE_URL:-}" ]; then
  EXPORTED_DB_SAFETY="$(node -e '
let parsed;
try { parsed = new URL(process.env.DATABASE_URL || ""); } catch { console.log("INVALID"); process.exit(0); }
const host = (parsed.hostname || "").toLowerCase();
const allowed = new Set(["localhost", "127.0.0.1", "::1", "postgres"]);
if (!allowed.has(host)) { console.log("REMOTE:" + host); process.exit(0); }
const dbName = parsed.pathname.replace(/^\//, "");
if (dbName.endsWith("_test") || dbName === "test") { console.log("TEST:" + dbName); process.exit(0); }
console.log("OK");
')"
  case "$EXPORTED_DB_SAFETY" in
    OK) ;;
    INVALID) die "Exported DATABASE_URL is not a valid URL." ;;
    REMOTE:*) die "Refusing local setup: exported DATABASE_URL targets remote host '${EXPORTED_DB_SAFETY#REMOTE:}'." ;;
    TEST:*) die "Refusing local setup: exported DATABASE_URL targets test database '${EXPORTED_DB_SAFETY#TEST:}'." ;;
    *) die "Unexpected DATABASE_URL check result: $EXPORTED_DB_SAFETY" ;;
  esac
fi

info "Installing locked dependencies with npm ci..."
npm ci

if [ ! -f "$ENV_FILE" ]; then
  cp "$ENV_EXAMPLE" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  info "Created .env from .env.example with restrictive permissions (600)."
else
  chmod 600 "$ENV_FILE"
  info "Existing .env found; preserving existing settings."
fi

# Safely update or inspect .env key-values without printing secrets or overwriting unrelated lines.
update_env_vars() {
  node -e '
const fs = require("node:fs");
const envPath = process.argv[1];
const updates = JSON.parse(process.argv[2]);
const raw = fs.readFileSync(envPath, "utf8");
const lines = raw.split(/\r?\n/);
const seen = new Set();
const out = lines.map((line) => {
  const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (!match) return line;
  const key = match[1];
  if (Object.prototype.hasOwnProperty.call(updates, key)) {
    seen.add(key);
    return `${key}=${updates[key]}`;
  }
  return line;
});
for (const [k, v] of Object.entries(updates)) {
  if (!seen.has(k)) {
    out.push(`${k}=${v}`);
  }
}
const finalText = out.filter((l, idx, arr) => !(idx === arr.length - 1 && l === "")).join("\n") + "\n";
fs.writeFileSync(envPath, finalText, { mode: 0o600 });
' "$ENV_FILE" "$1"
}

write_primary_api_key() {
  local env_file="$1"
  local api_key="$2"
  NEW_GROQ_KEY="$api_key" node -e '
const fs = require("node:fs");
const p = process.argv[1];
const k = process.env.NEW_GROQ_KEY;
if (!k) process.exit(1);
const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
let found = false;
const out = lines.map((l) => /^PRIMARY_API_KEY=/.test(l) ? (found = true, `PRIMARY_API_KEY=${k}`) : l);
if (!found) out.push(`PRIMARY_API_KEY=${k}`);
fs.writeFileSync(p, out.filter((l, i, a) => !(i === a.length - 1 && l === "")).join("\n") + "\n", { mode: 0o600 });
' "$env_file"
}

read_env_summary() {
  node -e '
const fs = require("node:fs");
const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
const map = {};
for (const line of lines) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const idx = t.indexOf("=");
  if (idx === -1) continue;
  map[t.slice(0, idx).trim()] = t.slice(idx + 1).trim();
}
const effectiveDbUrl = process.env.DATABASE_URL || map.DATABASE_URL || "";
const effectiveNodeEnv = process.env.NODE_ENV || map.NODE_ENV || "development";
console.log(JSON.stringify({
  hasDbUrl: Boolean(effectiveDbUrl),
  dbUrl: effectiveDbUrl,
  hasTestDbUrl: Boolean(process.env.TEST_DATABASE_URL || map.TEST_DATABASE_URL),
  hasPrimaryKey: Boolean(map.PRIMARY_API_KEY && !map.PRIMARY_API_KEY.startsWith("<")),
  nodeEnv: effectiveNodeEnv,
}));
' "$ENV_FILE"
}

SUMMARY_JSON="$(read_env_summary)"
HAS_DB_URL="$(node -e 'console.log(JSON.parse(process.argv[1]).hasDbUrl)' "$SUMMARY_JSON")"
HAS_TEST_DB_URL="$(node -e 'console.log(JSON.parse(process.argv[1]).hasTestDbUrl)' "$SUMMARY_JSON")"
HAS_PRIMARY_KEY="$(node -e 'console.log(JSON.parse(process.argv[1]).hasPrimaryKey)' "$SUMMARY_JSON")"
ENV_NODE_ENV="$(node -e 'console.log(JSON.parse(process.argv[1]).nodeEnv)' "$SUMMARY_JSON")"

if [ "$ENV_NODE_ENV" = "production" ]; then
  die "Local setup cannot run when effective NODE_ENV=production."
fi

if [ "$MODE" = "demo" ]; then
  unset PRIMARY_PROVIDER PRIMARY_BASE_URL PRIMARY_API_KEY PRIMARY_MODEL \
    FALLBACK_ENABLED FALLBACK_PROVIDER FALLBACK_BASE_URL FALLBACK_API_KEY FALLBACK_MODEL
fi

# Populate default local Compose PostgreSQL URLs only when missing.
if [ "$HAS_DB_URL" != "true" ]; then
  if [ "$HAS_TEST_DB_URL" != "true" ]; then
    update_env_vars '{"DATABASE_URL":"postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway","DATABASE_SSL":"false","TEST_DATABASE_URL":"postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway_test"}'
  else
    update_env_vars '{"DATABASE_URL":"postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway","DATABASE_SSL":"false"}'
  fi
  info "Configured local Docker PostgreSQL URLs in .env."
elif [ "$HAS_TEST_DB_URL" != "true" ]; then
  update_env_vars '{"TEST_DATABASE_URL":"postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway_test"}'
fi

# Verify effective DATABASE_URL (exported env var takes precedence over .env) is local and non-test before touching Docker or running migrations.
DB_SAFETY_RESULT="$(node -e '
const fs = require("node:fs");
let dbUrl = process.env.DATABASE_URL || "";
if (!dbUrl) {
  const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
  for (const line of lines) {
    const m = /^DATABASE_URL=(.*)$/.exec(line.trim());
    if (m) dbUrl = m[1].trim();
  }
}
let parsed;
try { parsed = new URL(dbUrl); } catch { console.log("INVALID"); process.exit(0); }
const host = (parsed.hostname || "").toLowerCase();
const allowed = new Set(["localhost", "127.0.0.1", "::1", "postgres"]);
if (!allowed.has(host)) { console.log("REMOTE:" + host); process.exit(0); }
const dbName = parsed.pathname.replace(/^\//, "");
if (dbName.endsWith("_test") || dbName === "test") { console.log("TEST:" + dbName); process.exit(0); }
console.log("OK");
' "$ENV_FILE")"

case "$DB_SAFETY_RESULT" in
  OK) ;;
  INVALID) die "Effective DATABASE_URL is not a valid URL." ;;
  REMOTE:*) die "Refusing local setup: DATABASE_URL targets remote host '${DB_SAFETY_RESULT#REMOTE:}'." ;;
  TEST:*) die "Refusing local setup: DATABASE_URL targets test database '${DB_SAFETY_RESULT#TEST:}'." ;;
  *) die "Unexpected DATABASE_URL check result: $DB_SAFETY_RESULT" ;;
esac

if [ "$MODE" = "demo" ]; then
  update_env_vars '{"PRIMARY_PROVIDER":"demo","PRIMARY_BASE_URL":"","PRIMARY_MODEL":"demo-local-v1","FALLBACK_ENABLED":"false"}'
  info "Configured local demo provider (PRIMARY_PROVIDER=demo, PRIMARY_MODEL=demo-local-v1; no external API key required)."
else
  # Live Groq mode: preserve existing working key unless user chooses to replace it.
  if [ "$HAS_PRIMARY_KEY" = "true" ]; then
    if [ -t 0 ]; then
      read -rp 'An existing PRIMARY_API_KEY is already configured in .env. Keep it? [Y/n]: ' KEEP_KEY
      if [[ "${KEEP_KEY:-Y}" =~ ^[Nn]$ ]]; then
        printf 'Obtain a Groq API key at: https://console.groq.com/keys\n'
        read -rsp 'Enter Groq API key: ' NEW_GROQ_KEY
        printf '\n'
        [ -n "$NEW_GROQ_KEY" ] || die "Groq API key cannot be empty."
        write_primary_api_key "$ENV_FILE" "$NEW_GROQ_KEY"
        unset NEW_GROQ_KEY
        info "Updated PRIMARY_API_KEY in .env."
      else
        info "Preserved existing PRIMARY_API_KEY in .env."
      fi
    else
      info "Preserved existing PRIMARY_API_KEY in .env."
    fi
  else
    GROQ_INPUT="${GROQ_API_KEY:-}"
    if [ -z "$GROQ_INPUT" ]; then
      if [ -t 0 ]; then
        printf 'Obtain a Groq API key at: https://console.groq.com/keys\n'
        read -rsp 'Enter Groq API key: ' GROQ_INPUT
        printf '\n'
      else
        die "Live mode requires PRIMARY_API_KEY in .env or GROQ_API_KEY in environment (get one at https://console.groq.com/keys, or run ./scripts/setup.sh --demo)."
      fi
    fi
    [ -n "$GROQ_INPUT" ] || die "Groq API key cannot be empty."
    write_primary_api_key "$ENV_FILE" "$GROQ_INPUT"
    unset GROQ_INPUT NEW_GROQ_KEY
    info "Saved Groq API key to .env without echoing."
  fi

  update_env_vars '{"PRIMARY_PROVIDER":"groq","PRIMARY_BASE_URL":"https://api.groq.com/openai/v1","PRIMARY_MODEL":"openai/gpt-oss-20b"}'
  info "Configured live Groq provider (openai/gpt-oss-20b)."
fi

info "Starting local PostgreSQL service via Docker Compose..."
if ! docker compose up -d postgres; then
  die "Failed to start Docker Compose PostgreSQL. If another local Postgres container is already bound to port 5432, check 'docker ps' and ensure DATABASE_URL in .env matches it (never deleting existing volumes)."
fi

info "Waiting for PostgreSQL readiness (timeout: 30s)..."
READY=false
for _ in $(seq 1 30); do
  if docker compose exec -T postgres pg_isready -U postgres -d llm_gateway >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 1
done

if [ "$READY" != "true" ]; then
  die "PostgreSQL did not become ready within 30 seconds."
fi

# Ensure the separate disposable test database exists without altering development data.
if ! docker compose exec -T postgres psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'llm_gateway_test'" | grep -q 1; then
  docker compose exec -T postgres psql -U postgres -c "CREATE DATABASE llm_gateway_test;" >/dev/null
  info "Created disposable integration test database 'llm_gateway_test'."
fi

info "Running committed database migrations..."
npm run migration:run

printf '\nLocal setup complete (%s mode).\n' "$MODE"
printf 'Next steps:\n'
if [ "$MODE" = "demo" ]; then
  printf '  - Quick single-command demo: ./scripts/demo.sh\n'
  printf '  - Or manually issue a key:   npm run keys:create -- --name local-demo --limit 20\n'
else
  printf '  - Issue a local virtual key: npm run keys:create -- --name local-live --limit 10\n'
fi
printf '  - Start dev server:          npm run dev\n'
printf '  - Open Swagger UI:           http://localhost:3000/docs/\n'
printf '  - Run full test suite:       npm run test:all\n'
