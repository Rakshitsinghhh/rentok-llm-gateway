# RentOk Minimal LLM Gateway

A minimal, production-hardened HTTP gateway sitting between callers and upstream OpenAI-compatible LLM providers. Callers authenticate with gateway-issued virtual API keys (`llmg_...`) rather than upstream provider credentials, while the gateway enforces atomic per-key lifetime request budgets in PostgreSQL, persists durable request and attempt-level token/cost accounting, applies a bounded single-fallback policy, and serves interactive OpenAPI 3.1 documentation at `/docs`.

## Architecture

```text
Client / curl / Swagger UI (/docs)
   | HTTPS + Authorization: Bearer llmg_<token>
   v
Express App (src/app.ts)
   |-- requestIdMiddleware (server UUID -> X-Request-Id)
   |-- express.json (64 KiB cap; malformed/oversized JSON -> 400 / 413)
   |-- Public endpoints: GET /health, GET /ready, GET /openapi.json, GET /docs
   |-- Bearer Auth Middleware (SHA-256 hash lookup on active virtual_keys)
   |-- Zod Request Schema (gateway-chat, non-streaming, max 8,000 chars)
   v
GatewayService (src/services/gateway.ts)
   |-- 1. Atomic PostgreSQL Admission (UPDATE virtual_keys + INSERT gateway_requests)
   |-- 2. Start Attempt Row (status='started', pricing snapshot)
   |-- 3. Upstream Provider Call (OpenAICompatibleAdapter, bounded timeout & 1 MiB body cap)
   |-- 4. Eligible Retryable Error -> persist attempt 1 -> single Fallback Attempt
   |-- 5. Atomic Finalization (provider_attempts + gateway_requests in 1 transaction)
   v
Normalized JSON Response (or sanitized error with X-Request-Id)
```

## Technology Stack

- **Runtime & Language**: Node.js `24` LTS (`.nvmrc`, `engines.node >= 22.0.0`), strict TypeScript (`5.x`)
- **HTTP & Docs**: Express `4.21.x`, Zod `3.24.x`, OpenAPI `3.1.0`, `swagger-ui-express` (local assets)
- **Persistence & Accounting**: PostgreSQL `16+`, TypeORM `0.3.31` (`synchronize: false`, parameterized SQL), `decimal.js`
- **Logging & Testing**: Pino (with credential/prompt redaction), Vitest, Supertest, Docker, GitHub Actions

## Prerequisites

- Node.js `24` LTS (or `>= 22`) and `npm`
- PostgreSQL `16+` (via local Docker Desktop / WSL2 or managed PostgreSQL)
- At least one OpenAI-compatible LLM API key (currently verified with **Groq** `openai/gpt-oss-20b`)

## Local Development Setup

### Windows Docker Desktop & WSL2 PostgreSQL Setup

If developing on Windows with WSL2:
1. Enable **WSL 2 integration** for your Ubuntu distro in **Docker Desktop -> Settings -> Resources -> WSL Integration**.
2. Start PostgreSQL from the repository root (`compose.yaml`):
   ```bash
   docker compose up -d postgres
   ```
   *(If you already run an existing PostgreSQL container on port `5432`, configure `DATABASE_URL` and a separate disposable `TEST_DATABASE_URL` in `.env` pointing to two distinct databases—e.g. `llm_gateway` and `llm_gateway_test`—without deleting existing volumes.)*
3. Verify connectivity (`localhost:5432` forwards between WSL2 and Docker Desktop).

### Install, Migrate, and Run

1. Install locked dependencies:
   ```bash
   npm ci
   ```
2. Create `.env` from `.env.example` (never commit `.env`):
   ```bash
   cp .env.example .env
   ```
   *(In non-production, `loadDbEnv()` / `loadAppEnv()` load `.env` automatically without overriding variables already exported in the shell. In `NODE_ENV=production`, `.env` is ignored and host environment variables are required.)*
3. Run committed database migrations:
   ```bash
   npm run migration:run
   ```
4. Issue a local virtual key (printed **once**; store securely):
   ```bash
   npm run keys:create -- --name local-dev --limit 5
   ```
5. Start the development server:
   ```bash
   npm run dev
   ```

## Environment Variable Reference

| Variable | Purpose | Default / Validation Rule |
| --- | --- | --- |
| `NODE_ENV` | `development`, `test`, or `production` | `development` |
| `PORT` | HTTP bind port (`0.0.0.0`) | `3000` |
| `DOCS_ENABLED` | Mount `/docs` and `/openapi.json` (`true` / `false`) | `true` |
| `DATABASE_URL` | PostgreSQL connection string | Required; in `production`, cannot match `TEST_DATABASE_URL` or end with `_test` |
| `DATABASE_SSL` | Enforce TLS (`true`/`require`), disable (`false`), or infer from `sslmode` | Optional (`false` locally; `true` recommended in prod) |
| `TEST_DATABASE_URL` | Separate disposable PostgreSQL DB for `npm run test:integration` | Used by integration tests only |
| `PRIMARY_PROVIDER` | Primary provider identifier | `nvidia` (configured as `groq` in verified setup) |
| `PRIMARY_BASE_URL` | OpenAI-compatible base URL | Required; must be `https://` in `production` |
| `PRIMARY_API_KEY` | Primary upstream provider API key (server-side only) | Required |
| `PRIMARY_MODEL` | Exact upstream model ID (e.g. `openai/gpt-oss-20b`) | Required |
| `FALLBACK_ENABLED` | Enable single secondary fallback (`true` / `false`) | `false` |
| `FALLBACK_PROVIDER` | Secondary provider identifier | `groq` (or `nvidia`) |
| `FALLBACK_BASE_URL` | Secondary base URL | Required (`https://` in prod) if `FALLBACK_ENABLED=true` |
| `FALLBACK_API_KEY` | Secondary provider API key | Required if `FALLBACK_ENABLED=true` |
| `FALLBACK_MODEL` | Secondary upstream model ID | Required if `FALLBACK_ENABLED=true` |
| `PROVIDER_TIMEOUT_MS` | Per-attempt upstream timeout (ms) | `15000` |
| `REQUEST_DEADLINE_MS` | Overall gateway deadline (ms) | `35000` (must be `> PROVIDER_TIMEOUT_MS`) |
| `LOG_LEVEL` | Pino log level | `info` |

## Virtual API Key CLI

- **Create a key** (development / compiled production):
  ```bash
  npm run keys:create -- --name reviewer --limit 20
  # Inside production container:
  npm run keys:create:prod -- --name reviewer --limit 20
  ```
- **Revoke a key** (preserves audit/usage history; sets `active = false`):
  ```bash
  npm run keys:revoke -- --id <virtual-key-uuid>
  # Inside production container:
  npm run keys:revoke:prod -- --id <virtual-key-uuid>
  ```

## API Documentation (OpenAPI 3.1 & Swagger UI)

When `DOCS_ENABLED=true`:
- **Interactive Swagger UI**: `GET /docs` (redirects cleanly to `/docs/`; loads local `swagger-ui-dist` assets with `persistAuthorization: false`, `validatorUrl: null`, and `queryConfigEnabled: false`)
- **OpenAPI 3.1 Specification JSON**: `GET /openapi.json`

Use the **Authorize** button in `/docs` to enter a gateway virtual key (`llmg_...`) for interactive testing. No credentials are embedded or persisted.

## API Contract & cURL Examples

### Health & Readiness

```bash
curl -fsS http://localhost:3000/health
# {"status":"ok"}

curl -fsS http://localhost:3000/ready
# {"status":"ready"}
```

### Chat Completion (`POST /v1/chat/completions`)

Strict non-streaming request contract:
- `model`: must equal `"gateway-chat"` (mapped server-side to the configured upstream model)
- `messages`: `1–20` items (`system` / `user` / `assistant`), non-empty `content`, combined `content.length <= 8000`
- `max_tokens`: integer `1..512` (default `128`; for reasoning models such as `openai/gpt-oss-20b`, use `>= 128` so reasoning tokens do not exhaust output before final `content` is emitted)
- `temperature`: `0..1` (default `0.2`)
- `stream`: omitted or `false` (streaming rejected with `400 INVALID_REQUEST`)
- Body limit: `64 KiB` (`413 PAYLOAD_TOO_LARGE` above limit)

```bash
curl -sS http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gateway-chat",
    "messages": [
      {"role": "system", "content": "Answer concisely."},
      {"role": "user", "content": "Explain a database index in one sentence."}
    ],
    "max_tokens": 128,
    "temperature": 0.2,
    "stream": false
  }'
```

Example response:
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "object": "chat.completion",
  "created": 1797326400,
  "model": "gateway-chat",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "A database index speeds up row lookups at the cost of extra storage and write overhead."
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 79,
    "completion_tokens": 152,
    "total_tokens": 231
  },
  "gateway": {
    "provider": "groq",
    "upstream_model": "openai/gpt-oss-20b",
    "fallback_used": false,
    "accounting_complete": true
  }
}
```

### Usage & Spend (`GET /v1/usage`)

```bash
curl -fsS http://localhost:3000/v1/usage \
  -H "Authorization: Bearer $GATEWAY_KEY"
```

Example observed response:
```json
{
  "key_id": "<uuid>",
  "budget_type": "lifetime_requests",
  "limit": 5,
  "admitted": 1,
  "remaining": 4,
  "succeeded": 1,
  "failed": 0,
  "pending": 0,
  "provider_attempts": 1,
  "known_input_tokens": 79,
  "known_output_tokens": 152,
  "known_estimated_cost_usd": "0.0000681500",
  "unknown_cost_attempts": 0,
  "unknown_usage_attempts": 0,
  "accounting_complete": true
}
```

### Budget Exhaustion Behavior

Verified sequentially against live Groq (`openai/gpt-oss-20b`) using a dedicated `limit=5` smoke key:
- Requests 1–5: `HTTP 200` (`395` prompt tokens, `189` completion tokens, `known_estimated_cost_usd: "0.0001351900"`)
- Request 6: `HTTP 429` (`BUDGET_EXCEEDED`), `0` upstream calls, `requests_admitted = 5` in PostgreSQL
- Subsequent `GET /v1/usage`: `HTTP 200` with `remaining: 0` (revoked keys receive `HTTP 401`)

### Provider Fallback Behavior

- Attempt 1 calls `PRIMARY_PROVIDER`.
- On retryable failures (`timeout`, `transport`, `429`, `5xx`, or malformed `2xx`), if `FALLBACK_ENABLED=true`, attempt 1 failure was persisted, and sufficient deadline remains, the gateway makes **at most 1** fallback call to `FALLBACK_PROVIDER`.
- Non-retryable `400`/`401`/`403`/`404`/`422` errors fail fast with sanitized `502 UPSTREAM_FAILURE`.
- Verified via controlled fault-injection primary + live Groq fallback (`503` -> `200` fallback; `timeout` -> `200` fallback, `provider_attempts: 4` for `2` admitted requests, `accounting_complete: false`). Live Groq -> NVIDIA fallback requires `FALLBACK_API_KEY` (NVIDIA NIM key).

## Pricing & Accounting Basis

Configured in [src/config/models.ts](src/config/models.ts) using `decimal.js` and `numeric(20, 10)` rate snapshots:

| Provider | Model ID | Input / 1M | Output / 1M | Currency | Source URL | Verified Date | Pricing Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `groq` | `openai/gpt-oss-20b` | `$0.17` | `$0.36` | `USD` | `https://console.groq.com/docs/model/openai/gpt-oss-20b` | `2026-12-15` | `groq-gpt-oss-20b-2026-12-15` |

*Note*: Groq publishes a discounted cached-input rate (`$0.09`/1M) and reasoning tokens may count toward `completion_tokens`. This gateway calculates estimates strictly from `prompt_tokens` and `completion_tokens` at standard input/output rates; estimated USD is not guaranteed to match the provider's invoice. Models without a verified pricing entry keep `estimated_cost_usd = null` and `accounting_complete = false`.

## Testing Commands

```bash
npm run typecheck         # Strict TypeScript check across src/ and tests/
npm run build             # Compile dist/
npm test                  # Unit tests (tests/unit)
npm run test:integration  # Supertest + real PostgreSQL concurrency & resilience tests
npm run test:all          # All unit + integration tests
```

## Deployment & Docs

- Deployment instructions, platform comparison (Render/Neon, Railway, Azure Container Apps), and rollback procedure: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Architecture & tradeoff rationale: [DECISIONS.md](DECISIONS.md)
- AI engineering log: [AI-LOG.md](AI-LOG.md)
- First-principles study guide & interview Q&A: [docs/ENGINEERING_WALKTHROUGH.md](docs/ENGINEERING_WALKTHROUGH.md)
- Under-5-minute demo script: [docs/DEMO.md](docs/DEMO.md)

## Known Limitations

- Enforces a lifetime admission-count cap, not a hard token or currency pre-reservation cap.
- Admitted requests that fail upstream or post-provider do not refund their lifetime request unit.
- Process crashes between admission and finalization leave `pending`/`started` rows with no background recovery job.
- Client retries consume new request units (idempotency keys are out of scope).
- Client disconnects after admission do not cancel/refund the admitted unit.
- `/ready` checks PostgreSQL connectivity, not upstream provider uptime.
