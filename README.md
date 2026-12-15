# RentOk Minimal LLM Gateway

A minimal, production-hardened HTTP gateway in Node.js, TypeScript, Express, TypeORM, and PostgreSQL. Callers authenticate with gateway-issued virtual API keys (`llmg_...`) rather than upstream provider credentials while the gateway enforces atomic per-key lifetime request budgets, persists attempt-level token/cost accounting, and handles bounded provider fallback.

## Live Deployment & Reviewer Links

- **Production Gateway**: https://rentok-llm-gateway-0vgp.onrender.com *(root `/` redirects to `/docs/`)*
- **Live Swagger UI**: https://rentok-llm-gateway-0vgp.onrender.com/docs/
- **OpenAPI 3.1 JSON**: https://rentok-llm-gateway-0vgp.onrender.com/openapi.json
- **Health & Readiness**: [`/health`](https://rentok-llm-gateway-0vgp.onrender.com/health) | [`/ready`](https://rentok-llm-gateway-0vgp.onrender.com/ready)
- **GitHub Repository**: https://github.com/Rakshitsinghhh/rentok-llm-gateway

> **Reviewer Quick Start**: You do **not** need to install anything or supply a Groq/NVIDIA API key. A dedicated reviewer virtual API key is provided privately with the submission (never committed to this repository). Follow **[QUICKSTART.md](QUICKSTART.md)** (~2 minutes) or run `./scripts/smoke-test.sh`. Note that the free-tier Render instance and Neon serverless database may take a few seconds to cold-start after inactivity.

## Verified Test Results

Executed locally against Node.js `24.19.0` and a separate disposable PostgreSQL test database (`TEST_DATABASE_URL`):

- `npm run typecheck`: **Passed** (`0` errors across `src/` and `tests/`)
- `npm run build`: **Passed**
- `npm run test:all`: **`50/50` tests passed** across `11` files (`0` skipped) — **`38` unit tests** + **`12` real PostgreSQL integration tests** (including `2`-way and `20`-way concurrent admission tests, trigger-backed transaction rollback, fallback matrix, and DB outage `503` handling)

## Key Guides & Documentation

| Document | Purpose |
| --- | --- |
| [QUICKSTART.md](QUICKSTART.md) | 2-minute reviewer guide for testing the live Render deployment via Swagger UI or `curl` |
| [SETUP.md](SETUP.md) | Complete local installation, Docker/WSL2 PostgreSQL setup, tests, and troubleshooting |
| [DECISIONS.md](DECISIONS.md) | Architectural rationale, tradeoffs, concurrency analysis, and 1-week roadmap |
| [AI-LOG.md](AI-LOG.md) | Honest AI engineering diary (TypeORM tuple bug, Neon debugging, credential catches) |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Live Render + Neon PostgreSQL 18.7 architecture, env config, migrations, and rollback |
| [docs/ENGINEERING_WALKTHROUGH.md](docs/ENGINEERING_WALKTHROUGH.md) | First-principles guide, file breakdown, 8 Mermaid traces, and 35 interview Q&As |
| [docs/DEMO.md](docs/DEMO.md) | Under-5-minute reviewer walkthrough script |

---

## Requirement-to-Evidence Summary

| Requirement | Implementation | Relevant Tests | Live Verification Evidence | Known Limitations |
| --- | --- | --- | --- | --- |
| **Real LLM proxy** (`POST /v1/chat/completions`) | [src/routes/chat.ts](src/routes/chat.ts), [src/schemas/chat.ts](src/schemas/chat.ts), [src/providers/openai.ts](src/providers/openai.ts) | [schema.test.ts](tests/unit/schema.test.ts), [openai-adapter.test.ts](tests/unit/openai-adapter.test.ts), [gateway.integration.test.ts](tests/integration/gateway.integration.test.ts) | Production Groq `openai/gpt-oss-20b` returned `HTTP 200` (`1924 ms`, `79` input / `125` output / `204` total tokens, `fallback_used: false`, `accounting_complete: true`). | Non-streaming text chat only (`gateway-chat` alias); reasoning models require `max_tokens >= 128`. |
| **Virtual API keys** (`llmg_...`) | [src/lib/keys.ts](src/lib/keys.ts), [src/middleware/auth.ts](src/middleware/auth.ts), [src/repositories/keys-repository.ts](src/repositories/keys-repository.ts), [src/cli/keys.ts](src/cli/keys.ts) | [keys.test.ts](tests/unit/keys.test.ts), [gateway.integration.test.ts](tests/integration/gateway.integration.test.ts) | Production virtual key creation succeeded; unauthenticated/revoked keys return `401 INVALID_API_KEY`; tracked-file secret scan clean. | Keys cannot be recovered if lost (SHA-256 digest only); CLI issuance rather than admin HTTP API. |
| **Atomic budget enforcement** | [src/repositories/gateway-repository.ts](src/repositories/gateway-repository.ts) (`admitRequest`), [src/lib/typeorm-result.ts](src/lib/typeorm-result.ts) | [typeorm-result.test.ts](tests/unit/typeorm-result.test.ts), [gateway.integration.test.ts](tests/integration/gateway.integration.test.ts) | Exhausted production key returned `HTTP 429 BUDGET_EXCEEDED` while `GET /v1/usage` stayed `200`; `2`-way (`limit=1`) and `20`-way (`limit=5`) parallel DB concurrency tests pass. | Lifetime admitted-request cap (not hard USD pre-reservation); failed admitted requests consume 1 unit without refunds. |
| **Persistent usage & estimated spend** (`GET /v1/usage`) | [src/routes/usage.ts](src/routes/usage.ts), [src/services/pricing.ts](src/services/pricing.ts), [src/config/models.ts](src/config/models.ts) | [pricing.test.ts](tests/unit/pricing.test.ts), [gateway.integration.test.ts](tests/integration/gateway.integration.test.ts) | Production `GET /v1/usage` returned `HTTP 200` after exhaustion; initial failed attempt recorded unknown usage/`null` cost. For the `79`/`125`-token call, expected calculated cost is `0.0000584300` USD *(persisted production subtotal was not separately re-queried after that call; local/test DB `GET /v1/usage` with `79`/`152` -> `"0.0000681500"` confirmed)*. | Standard input/output rates (`$0.17`/`$0.36` per 1M) only; cached-input discounts not modeled; estimates may differ from provider invoices. |
| **Fallback & resilience** | [src/services/gateway.ts](src/services/gateway.ts), [src/providers/registry.ts](src/providers/registry.ts) | [gateway-policy.test.ts](tests/unit/gateway-policy.test.ts), [gateway.integration.test.ts](tests/integration/gateway.integration.test.ts) | Controlled fault-injection primary -> live Groq fallback (`503` & `timeout`) and full automated failure matrix verified. Production runs fail-fast (`FALLBACK_ENABLED=false`). | Live Groq -> NVIDIA fallback requires `FALLBACK_API_KEY`; crashes mid-flight leave `pending`/`started` rows without auto-recovery. |
| **Public HTTPS deployment** | [Dockerfile](Dockerfile), [src/db/data-source.ts](src/db/data-source.ts), [src/db/run-migrations.ts](src/db/run-migrations.ts) | [data-source.test.ts](tests/unit/data-source.test.ts), [env.test.ts](tests/unit/env.test.ts), [openapi.test.ts](tests/unit/openapi.test.ts) | Render Docker service + Neon PostgreSQL 18.7 (`sslmode=verify-full`) serving `HTTP 200` on `/health`, `/ready`, `/docs/`, `/openapi.json`. | Render free tier spins down when idle (cold-start latency); `/ready` checks DB connectivity rather than upstream LLM uptime. |

---

## Architecture

```text
Client / curl / Swagger UI (/docs/)
   | HTTPS + Authorization: Bearer llmg_<token>
   v
Express App (src/app.ts)
   |-- requestIdMiddleware (server UUID -> X-Request-Id)
   |-- express.json (64 KiB cap; malformed/oversized JSON -> 400 / 413)
   |-- Public: GET / (redirect -> /docs/), GET /health, GET /ready, GET /openapi.json, GET /docs
   |-- Bearer Auth Middleware (SHA-256 hash lookup on active virtual_keys)
   |-- Zod Request Schema (gateway-chat, non-streaming, <= 8,000 chars)
   v
GatewayService (src/services/gateway.ts)
   |-- 1. Atomic PostgreSQL Admission (UPDATE virtual_keys + INSERT gateway_requests)
   |-- 2. Start Attempt Row (status='started', pricing snapshot)
   |-- 3. Upstream Provider Call (OpenAICompatibleAdapter, bounded timeout & 1 MiB cap)
   |-- 4. Eligible Retryable Error -> persist attempt 1 -> optional single Fallback Attempt
   |-- 5. Atomic Finalization (provider_attempts + gateway_requests in 1 transaction)
   v
Normalized JSON Response (or sanitized error with X-Request-Id)
```

---

## Helper Scripts & API Client Examples

- **Local setup assistant**: `./scripts/setup.sh` (installs locked deps, safely initializes `.env`, starts local Docker Postgres, runs migrations)
- **Automated smoke test**: `./scripts/smoke-test.sh` (non-consuming by default; `--live` sends 1 chat completion)
- **VS Code REST Client**: [examples/gateway.http](examples/gateway.http)
- **Postman Collection**: [examples/RentOk-LLM-Gateway.postman_collection.json](examples/RentOk-LLM-Gateway.postman_collection.json)

---

## Testing & Operational Commands

```bash
npm run typecheck         # Typecheck src/ and tests/
npm run build             # Compile TypeScript to dist/
npm test                  # Unit tests (tests/unit)
npm run test:integration  # Real PostgreSQL concurrency & resilience tests (TEST_DATABASE_URL)
npm run test:all          # All 50 unit + integration tests

npm run migration:run     # Apply migrations locally (tsx)
npm run migration:run:prod
npm run keys:create -- --name local-dev --limit 5
npm run keys:revoke -- --id <virtual-key-uuid>
```

For full local prerequisites, Docker Compose notes, and troubleshooting, see **[SETUP.md](SETUP.md)**.
