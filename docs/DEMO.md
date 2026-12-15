# Reviewer Demonstration Guide (< 5 Minutes)

Target duration: **4 minutes 45 seconds**.

## Two Ways to Run the Demo

- **Hosted Production Demo** (`https://rentok-llm-gateway-0vgp.onrender.com`): Use dedicated demo keys (`--name demo-main --limit 3` and `--name demo-exhaust --limit 1`)—never consume the reviewer key's budget.
- **Credential-Free Local Demo** (`./scripts/demo.sh`): Starts local Docker PostgreSQL, runs migrations, creates one reusable `local-demo` key, and launches the gateway with `DemoProviderAdapter` (`$0.00` simulated cost) at `http://localhost:3000/docs/`.

## Before Recording (Safety Checklist — Hosted Demo)

1. Warm up the Render free-tier service beforehand if needed (`curl -fsS https://rentok-llm-gateway-0vgp.onrender.com/ready`).
2. Issue **dedicated demo keys** (`--name demo-main --limit 3` and `--name demo-exhaust --limit 1`)—never consume the reviewer key's budget or expose `.env`, `PRIMARY_API_KEY`, or `DATABASE_URL` on screen:
   ```bash
   NODE_ENV=production DATABASE_URL="<NEON_URL>" DATABASE_SSL=true \
     npm run keys:create:prod -- --name demo-main --limit 3
   NODE_ENV=production DATABASE_URL="<NEON_URL>" DATABASE_SSL=true \
     npm run keys:create:prod -- --name demo-exhaust --limit 1
   ```
3. Store keys in hidden shell variables before recording:
   ```bash
   export GATEWAY_URL="https://rentok-llm-gateway-0vgp.onrender.com"
   read -rsp 'Demo key: ' DEMO_KEY; echo
   read -rsp 'Exhaust key: ' EXHAUST_KEY; echo
   ```

---

## Timeline & Script

### 0:00–0:30 — Problem & Architecture
- **Say**: "Teams can't share raw Groq or NVIDIA keys across applications without risking credential leaks or uncontrolled spend. This TypeScript/Express gateway sits in front of LLMs on Render + Neon PostgreSQL using SHA-256 virtual keys, atomic PostgreSQL admission budgets, attempt-level spend logging, and bounded fallback."
- **Show**: Architecture diagram in `README.md` or `DECISIONS.md`.

### 0:30–1:15 — Swagger UI & Virtual Key Auth
- **Show**: Open `https://rentok-llm-gateway-0vgp.onrender.com/health`, `/ready`, and `/docs/` in browser.
- **Point out**:
  - OpenAPI 3.1 contract (`/openapi.json`), local Swagger assets, `VirtualApiKey` Bearer scheme (not JWT), and strict `gateway-chat` schema (`max_tokens <= 512`, `stream: false`).
  - Demonstrate unauthenticated rejection (`401 INVALID_API_KEY`):
    ```bash
    curl -i -sS "$GATEWAY_URL/v1/chat/completions" \
      -H 'Content-Type: application/json' \
      -d '{"model":"gateway-chat","messages":[{"role":"user","content":"Hi"}]}'
    ```

### 1:15–2:00 — Live Production Chat Completion
- **Run** (using `$DEMO_KEY`, `max_tokens: 128` for Groq `openai/gpt-oss-20b`):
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
- **Point out**: `admitted`, `remaining`, `provider_attempts`, `known_input_tokens`, `known_output_tokens`, and `known_estimated_cost_usd` (`decimal.js`, `$0.17`/1M input, `$0.36`/1M output). Note that failed attempts record `null` cost (`unknown_cost_attempts`) rather than `0`.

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
- **Point out**: Call 1 returns `200`; Call 2 returns `429 BUDGET_EXCEEDED` without touching Groq, while `GET /v1/usage` stays readable (`remaining: 0`).

### 3:20–4:00 — Atomic Concurrency Enforcement
- **Show**: `admitRequest()` in `src/repositories/gateway-repository.ts` and the `20 parallel requests, limit=5` integration test in `tests/integration/gateway.integration.test.ts`.
- **Explain**: PostgreSQL `READ COMMITTED` row locks serialize concurrent `UPDATE virtual_keys ... WHERE requests_admitted < request_limit RETURNING ...` updates across processes, and `parsePostgresMutationResult()` validates the `[rows, affected]` tuple returned by TypeORM.

### 4:00–4:40 — Fallback Policy & Controlled Evidence
- **Show**: `src/services/gateway.ts` + `npm run test:all` results.
- **Explain**: Production currently runs single-provider fail-fast (`FALLBACK_ENABLED=false`), while optional bounded fallback (max 1 attempt on retryable errors within `REQUEST_DEADLINE_MS`) was verified via automated tests and a controlled fault-injection primary -> live Groq test.

### 4:40–5:00 — Limitations & Next Week
- **Summarize**: Render free-tier cold starts, lifetime request caps (not hard USD pre-reservation), simplified standard-rate estimates, no refunds on post-admission failures, and what you would add next week (idempotency keys + stale-attempt reconciler, worst-case USD reservation/settlement, rate limiting).

## After Recording

```bash
unset DEMO_KEY EXHAUST_KEY
```
Revoke temporary demo keys (`npm run keys:revoke:prod -- --id <uuid>`).
