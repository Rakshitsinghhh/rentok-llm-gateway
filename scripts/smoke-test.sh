#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-https://rentok-llm-gateway-0vgp.onrender.com}"
LIVE_MODE=false

usage() {
  cat <<'EOF'
Usage: ./scripts/smoke-test.sh [--live] [--base-url <url>]

Runs non-consuming health, readiness, OpenAPI, and auth checks by default.
Pass --live to send one real POST /v1/chat/completions request (consumes 1 unit).
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --live)
      LIVE_MODE=true
      shift
      ;;
    --base-url)
      [ "$#" -ge 2 ] || { printf 'Missing value for --base-url\n' >&2; exit 2; }
      BASE_URL="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

BASE_URL="${BASE_URL%/}"

command -v curl >/dev/null 2>&1 || { printf '[FAIL] curl is required\n' >&2; exit 1; }
command -v node >/dev/null 2>&1 || { printf '[FAIL] node is required\n' >&2; exit 1; }

PASS_COUNT=0
FAIL_COUNT=0
SKIP_COUNT=0

record_pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$1"
}

record_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$1" >&2
}

record_skip() {
  SKIP_COUNT=$((SKIP_COUNT + 1))
  printf '[SKIP] %s\n' "$1"
}

# Bounded retry helper for read-only endpoints (handles Render free-tier cold starts).
get_with_cold_start_retry() {
  local path="$1"
  local max_attempts=6
  local attempt=1
  local body_file
  body_file="$(mktemp)"

  while [ "$attempt" -le "$max_attempts" ]; do
    local code=""
    code="$(curl -sS --max-time 30 -o "$body_file" -w '%{http_code}' "${BASE_URL}${path}" 2>/dev/null)" || true
    code="${code:-000}"
    if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ] && [ "$code" != "504" ]; then
      LAST_STATUS="$code"
      LAST_BODY="$(cat "$body_file")"
      rm -f "$body_file"
      return 0
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
      printf '[INFO] %s returned HTTP %s (waiting 5s for cold start, attempt %d/%d)...\n' "$path" "$code" "$attempt" "$max_attempts"
      sleep 5
    else
      LAST_STATUS="$code"
      LAST_BODY="$(cat "$body_file")"
    fi
    attempt=$((attempt + 1))
  done

  rm -f "$body_file"
  return 0
}

LAST_STATUS=""
LAST_BODY=""

printf 'Target Gateway: %s\n' "$BASE_URL"

# 1. GET /health
get_with_cold_start_retry "/health"
if [ "$LAST_STATUS" = "200" ]; then
  record_pass "GET /health -> HTTP 200"
else
  record_fail "GET /health -> expected HTTP 200, got HTTP $LAST_STATUS"
fi

# 2. GET /ready
get_with_cold_start_retry "/ready"
if [ "$LAST_STATUS" = "200" ]; then
  record_pass "GET /ready -> HTTP 200"
else
  record_fail "GET /ready -> expected HTTP 200, got HTTP $LAST_STATUS"
fi

# 3. GET /openapi.json
OPENAPI_FILE="$(mktemp)"
OPENAPI_CODE="$(curl -sS --max-time 30 -o "$OPENAPI_FILE" -w '%{http_code}' "${BASE_URL}/openapi.json" 2>/dev/null)" || true
OPENAPI_CODE="${OPENAPI_CODE:-000}"
if [ "$OPENAPI_CODE" = "200" ] && node -e '
const fs = require("node:fs");
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!doc.openapi || !doc.paths || !doc.paths["/v1/chat/completions"]) process.exit(1);
' "$OPENAPI_FILE" 2>/dev/null; then
  record_pass "GET /openapi.json -> HTTP 200 and valid OpenAPI JSON"
else
  record_fail "GET /openapi.json -> expected HTTP 200 with valid OpenAPI JSON (got HTTP $OPENAPI_CODE)"
fi
rm -f "$OPENAPI_FILE"

# 4. Unauthenticated GET /v1/usage -> HTTP 401
UNAUTH_CODE="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "${BASE_URL}/v1/usage" 2>/dev/null)" || true
UNAUTH_CODE="${UNAUTH_CODE:-000}"
if [ "$UNAUTH_CODE" = "401" ]; then
  record_pass "Unauthenticated GET /v1/usage -> HTTP 401"
else
  record_fail "Unauthenticated GET /v1/usage -> expected HTTP 401, got HTTP $UNAUTH_CODE"
fi

# 5. Read GATEWAY_KEY from env or hidden prompt
GATEWAY_KEY="${GATEWAY_KEY:-}"
if [ -z "$GATEWAY_KEY" ] && [ -t 0 ]; then
  read -rsp 'Virtual API key (press Enter to skip authenticated checks): ' GATEWAY_KEY
  printf '\n'
fi

if [ -z "$GATEWAY_KEY" ]; then
  if [ "$LIVE_MODE" = "true" ]; then
    record_fail "GATEWAY_KEY is required when --live is passed"
  else
    record_skip "Authenticated GET /v1/usage (no GATEWAY_KEY supplied)"
    record_skip "POST /v1/chat/completions (read-only mode; pass --live to run)"
  fi
else
  # Pass Authorization via curl config stdin so the key is never visible in ps output.
  USAGE_BEFORE_FILE="$(mktemp)"
  USAGE_BEFORE_CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$GATEWAY_KEY" | curl -sS --max-time 20 -K - -o "$USAGE_BEFORE_FILE" -w '%{http_code}' "${BASE_URL}/v1/usage" 2>/dev/null)" || true
  USAGE_BEFORE_CODE="${USAGE_BEFORE_CODE:-000}"

  if [ "$USAGE_BEFORE_CODE" = "200" ] && node -e '
const fs = require("node:fs");
const u = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (typeof u.admitted !== "number" || typeof u.remaining !== "number") process.exit(1);
' "$USAGE_BEFORE_FILE" 2>/dev/null; then
    BEFORE_ADMITTED="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).admitted);' "$USAGE_BEFORE_FILE")"
    BEFORE_REMAINING="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).remaining);' "$USAGE_BEFORE_FILE")"
    record_pass "Authenticated GET /v1/usage -> HTTP 200 (admitted=${BEFORE_ADMITTED}, remaining=${BEFORE_REMAINING})"

    if [ "$LIVE_MODE" = "true" ]; then
      if [ "$BEFORE_REMAINING" -le 0 ]; then
        record_fail "Virtual key has 0 remaining allowance; refusing to execute --live chat completion"
      else
        CHAT_FILE="$(mktemp)"
        # Never retry POST /v1/chat/completions automatically (a timeout may consume budget).
        CHAT_CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$GATEWAY_KEY" | curl -sS --max-time 40 -K - -H 'Content-Type: application/json' -o "$CHAT_FILE" -w '%{http_code}' -d '{"model":"gateway-chat","messages":[{"role":"user","content":"Reply with the word OK."}],"max_tokens":128,"temperature":0.2,"stream":false}' "${BASE_URL}/v1/chat/completions" 2>/dev/null)" || true
        CHAT_CODE="${CHAT_CODE:-000}"

        if [ "$CHAT_CODE" = "200" ] && node -e '
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const content = c?.choices?.[0]?.message?.content;
if (c?.object !== "chat.completion" || typeof content !== "string" || content.length === 0 || !c?.gateway?.provider) process.exit(1);
' "$CHAT_FILE" 2>/dev/null; then
          CHAT_SUMMARY="$(node -e '
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
console.log(`provider=${c.gateway.provider}, model=${c.gateway.upstream_model}, total_tokens=${c.usage?.total_tokens ?? "null"}, accounting_complete=${c.gateway.accounting_complete}`);
' "$CHAT_FILE")"
          record_pass "POST /v1/chat/completions (--live) -> HTTP 200 (${CHAT_SUMMARY})"
        else
          record_fail "POST /v1/chat/completions (--live) -> HTTP $CHAT_CODE"
        fi
        rm -f "$CHAT_FILE"

        USAGE_AFTER_FILE="$(mktemp)"
        USAGE_AFTER_CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$GATEWAY_KEY" | curl -sS --max-time 20 -K - -o "$USAGE_AFTER_FILE" -w '%{http_code}' "${BASE_URL}/v1/usage" 2>/dev/null)" || true
        USAGE_AFTER_CODE="${USAGE_AFTER_CODE:-000}"
        if [ "$USAGE_AFTER_CODE" = "200" ]; then
          AFTER_INFO="$(node -e '
const fs = require("node:fs");
const u = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const before = Number(process.argv[2]);
if (u.admitted !== before + 1) process.exit(1);
console.log(`admitted=${u.admitted}, remaining=${u.remaining}, cost_usd=${u.known_estimated_cost_usd}`);
' "$USAGE_AFTER_FILE" "$BEFORE_ADMITTED" 2>/dev/null || true)"
          if [ -n "$AFTER_INFO" ]; then
            record_pass "GET /v1/usage post-completion -> HTTP 200 (${AFTER_INFO})"
          else
            record_fail "GET /v1/usage post-completion -> admitted count did not increment by 1"
          fi
        else
          record_fail "GET /v1/usage post-completion -> HTTP $USAGE_AFTER_CODE"
        fi
        rm -f "$USAGE_AFTER_FILE"
      fi
    else
      record_skip "POST /v1/chat/completions (read-only mode; pass --live to run 1 completion)"
    fi
  else
    record_fail "Authenticated GET /v1/usage -> expected HTTP 200, got HTTP $USAGE_BEFORE_CODE"
    if [ "$LIVE_MODE" = "true" ]; then
      record_skip "POST /v1/chat/completions (skipped because initial /v1/usage auth check failed)"
    fi
  fi
  rm -f "$USAGE_BEFORE_FILE"
fi

printf '\nSummary: %d passed, %d failed, %d skipped\n' "$PASS_COUNT" "$FAIL_COUNT" "$SKIP_COUNT"
if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
