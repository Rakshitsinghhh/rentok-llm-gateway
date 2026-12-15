# Reviewer Demonstration Guide (< 5 Minutes)

Target duration: **4 minutes 45 seconds**.

## Before Recording (Safety Checklist)

1. Ensure the server is running against your **deployed HTTPS URL** (or `http://localhost:3000` for a local dry run).
2. Create a **dedicated demo key** with a small limit (e.g. `--limit 3`) and a **1-request exhaustion key** (`--limit 1`) — never use your reviewer key or expose `.env`, `PRIMARY_API_KEY`, or `DATABASE_URL` on screen:
   ```bash
   npm run keys:create -- --name demo-main --limit 3
   npm run keys:create -- --name demo-exhaust --limit 1
   ```
3. Store keys in non-echoed shell variables before starting the recording:
   ```bash
   export GATEWAY_URL="https://your-deployed-host.example"
   read -rsp 'Demo key: ' DEMO_KEY; echo
   read -rsp 'Exhaust key: ' EXHAUST_KEY; echo
   ```

---

## Timeline & Script

### 0:00–0:30 — Problem & Architecture
- **Say**: "Teams can't hand raw Groq or NVIDIA keys to client apps without risking credential leaks or runaway spend. This minimal TypeScript/Express gateway puts a single trust boundary in front of LLMs using SHA-256 hashed virtual keys, atomic PostgreSQL request budgets, attempt-level spend tracking, and bounded single fallback."
- **Show**: Architecture diagram in `README.md` or `DECISIONS.md`.

### 0:30–1:15 — Swagger UI & Virtual Key Auth
- **Show**: Open `$GATEWAY_URL/health`, `$GATEWAY_URL/ready`, and `$GATEWAY_URL/docs/` in browser.
- **Point out**:
  - OpenAPI 3.1 contract (`/openapi.json`), local Swagger assets, `VirtualApiKey` Bearer scheme (not JWT), and strict `gateway-chat` schema (`max_tokens <= 512`, `stream: false`).
  - Show an unauthenticated request failing cleanly with `401 INVALID_API_KEY`:
    ```bash
    curl -i -sS "$GATEWAY_URL/v1/chat/completions" \
      -H 'Content-Type: application/json' \
      -d '{"model":"gateway-chat","messages":[{"role":"user","content":"Hi"}]}'
    ```

### 1:15–2:00 — Live Chat Completion
- **Run** (using `$DEMO_KEY`, `max_tokens: 128` for `openai/gpt-oss-20b`):
  ```bash
  curl -i -sS "$GATEWAY_URL/v1/chat/completions" \
    -H "Authorization: Bearer $DEMO_KEY" \
    -H 'Content-Type: application/json' \
    -d '{
      "model": "gateway-chat",
      "messages": [{"role": "user", "content": "Explain an API gateway in one sentence."}],
      "max_tokens": 128,
      "stream": false
    }'
  ```
- **Point out**: `X-Request-Id` header, `model: "gateway-chat"` vs `gateway.upstream_model: "openai/gpt-oss-20b"`, `usage` tokens, and `accounting_complete: true`.

### 2:00–2:40 — Usage, Tokens & Estimated Cost
- **Run**:
  ```bash
  curl -sS "$GATEWAY_URL/v1/usage" \
    -H "Authorization: Bearer $DEMO_KEY"
  ```
- **Point out**: Exact `admitted`, `remaining`, `provider_attempts`, `known_input_tokens`, `known_output_tokens`, and `known_estimated_cost_usd` computed via `decimal.js` (`$0.17`/1M input, `$0.36`/1M output). Explain that `unknown_cost_attempts` is tracked explicitly rather than coerced to `0`.

### 2:40–3:20 — Budget Exhaustion
- **Run** two requests using `$EXHAUST_KEY` (`limit=1`):
  ```bash
  curl -sS -o /dev/null -w "Call 1: HTTP %{http_code}\n" "$GATEWAY_URL/v1/chat/completions" \
    -H "Authorization: Bearer $EXHAUST_KEY" \
    -H 'Content-Type: application/json' \
    -d '{"model":"gateway-chat","messages":[{"role":"user","content":"Reply OK."}],"max_tokens":128,"stream":false}'

  curl -i -sS "$GATEWAY_URL/v1/chat/completions" \
    -H "Authorization: Bearer $EXHAUST_KEY" \
    -H 'Content-Type: application/json' \
    -d '{"model":"gateway-chat","messages":[{"role":"user","content":"Reply OK."}],"max_tokens":128,"stream":false}'
  ```
- **Point out**: Call 1 returns `200`; Call 2 returns `429 BUDGET_EXCEEDED` without touching the provider, while `GET /v1/usage` remains readable with `remaining: 0`.

### 3:20–4:00 — Atomic Concurrency Enforcement
- **Show**: `admitRequest()` in `src/repositories/gateway-repository.ts` and the `20 parallel requests, limit=5` integration test in `tests/integration/gateway.integration.test.ts`.
- **Explain**: PostgreSQL `READ COMMITTED` row locks serialize concurrent `UPDATE virtual_keys ... WHERE requests_admitted < request_limit RETURNING ...` calls across processes, and how `parsePostgresMutationResult()` fixed the TypeORM `[rows, affected]` tuple defect caught by our real DB tests.

### 4:00–4:40 — Fallback Policy & Controlled Evidence
- **Show**: `src/services/gateway.ts` + `npm run test:integration` output (and mention the controlled fault-injection primary -> live Groq fallback verification).
- **Explain**: Retryable `429`/`5xx`/timeouts allow at most 1 fallback to a different provider within `REQUEST_DEADLINE_MS`; non-retryable `401`/`400` fail fast (`502`); timeouts never auto-retry the same provider.

### 4:40–5:00 — Limitations & Next Week
- **Summarize**: Lifetime request cap (not hard USD pre-reservation), failed admitted requests consume 1 unit, no crash reconciler or idempotency keys yet—and what you would add first with one more week (idempotency + reconciler, then worst-case USD reservation/settlement).

## After Recording

```bash
unset DEMO_KEY EXHAUST_KEY
```
Revoke temporary demo keys if no longer needed (`npm run keys:revoke -- --id <uuid>`).
