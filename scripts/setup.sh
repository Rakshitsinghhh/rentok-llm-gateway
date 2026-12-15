#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$ROOT_DIR/.env"
ENV_EXAMPLE="$ROOT_DIR/.env.example"

info() {
  printf '[INFO] %s\n' "$1"
}

warn() {
  printf '[WARN] %s\n' "$1" >&2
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

info "Installing locked dependencies with npm ci..."
npm ci

if [ ! -f "$ENV_FILE" ]; then
  cp "$ENV_EXAMPLE" "$ENV_FILE"
  info "Created .env from .env.example (existing .env files are never overwritten)."
else
  info "Existing .env found; leaving it untouched."
fi

# Inspect .env without printing secrets or executing shell code.
DB_CHECK_RESULT="$(node -e '
const fs = require("node:fs");
const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
const map = {};
for (const line of lines) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const idx = trimmed.indexOf("=");
  if (idx === -1) continue;
  const k = trimmed.slice(0, idx).trim();
  const v = trimmed.slice(idx + 1).trim();
  map[k] = v;
}
const dbUrl = map.DATABASE_URL || "";
if (!dbUrl) {
  console.log("EMPTY_DATABASE_URL");
  process.exit(0);
}
let parsed;
try {
  parsed = new URL(dbUrl);
} catch {
  console.log("INVALID_DATABASE_URL");
  process.exit(0);
}
const host = (parsed.hostname || "").toLowerCase();
const allowedLocalHosts = new Set(["localhost", "127.0.0.1", "::1", "postgres"]);
if (!allowedLocalHosts.has(host)) {
  console.log("REMOTE_DATABASE_URL:" + host);
  process.exit(0);
}
const dbName = parsed.pathname.replace(/^\//, "");
if (dbName.endsWith("_test") || dbName === "test") {
  console.log("TEST_DATABASE_TARGET:" + dbName);
  process.exit(0);
}
const hasApiKey = Boolean(map.PRIMARY_API_KEY && !map.PRIMARY_API_KEY.startsWith("<"));
console.log("OK:" + (hasApiKey ? "KEY_SET" : "KEY_MISSING"));
' "$ENV_FILE")"

case "$DB_CHECK_RESULT" in
  EMPTY_DATABASE_URL)
    die "DATABASE_URL is empty in .env. Set a local PostgreSQL URL (for example: DATABASE_URL=postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway and DATABASE_SSL=false) and re-run ./scripts/setup.sh."
    ;;
  INVALID_DATABASE_URL)
    die "DATABASE_URL in .env is not a valid URL. Fix it and re-run ./scripts/setup.sh."
    ;;
  REMOTE_DATABASE_URL:*)
    REMOTE_HOST="${DB_CHECK_RESULT#REMOTE_DATABASE_URL:}"
    die "Refusing local setup: DATABASE_URL targets remote host '$REMOTE_HOST'. Use local PostgreSQL in .env."
    ;;
  TEST_DATABASE_TARGET:*)
    TEST_DB="${DB_CHECK_RESULT#TEST_DATABASE_TARGET:}"
    die "Refusing local setup: DATABASE_URL targets test database '$TEST_DB'. Keep TEST_DATABASE_URL separate from DATABASE_URL."
    ;;
  OK:*)
    KEY_STATUS="${DB_CHECK_RESULT#OK:}"
    ;;
  *)
    die "Unexpected configuration check output: $DB_CHECK_RESULT"
    ;;
esac

info "Starting local PostgreSQL service via Docker Compose..."
docker compose up -d postgres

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

info "Running committed database migrations..."
npm run migration:run

printf '\nSetup complete.\n'
if [ "$KEY_STATUS" = "KEY_MISSING" ]; then
  printf 'Next required steps:\n'
  printf '  1. Add your PRIMARY_API_KEY (and optional TEST_DATABASE_URL) to .env\n'
else
  printf 'Next steps:\n'
fi
printf '  - Create a local virtual key: npm run keys:create -- --name local-dev --limit 5\n'
printf '  - Start the dev server:       npm run dev\n'
printf '  - Open Swagger UI:            http://localhost:3000/docs/\n'
