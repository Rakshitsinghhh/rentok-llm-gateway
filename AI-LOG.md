# AI Engineering Log (`AI-LOG.md`)

> Honest diary of AI-assisted engineering for the RentOk Minimal LLM Gateway assignment.

## Tools & Models Used

| Date | Tool / Model | Task | Output Used | Verification / Human Control |
| --- | --- | --- | --- | --- |
| 2026-12-14 | Technical Design Spec (`RentOk \| Minimal LLM Gateway` PDF) | Architecture, 3-table PostgreSQL schema, atomic admission SQL pattern, resilience policy | Project layout, table definitions, acceptance test matrix | Cross-checked against the original take-home brief; dropped UI/streaming/Redis bloat |
| 2026-12-14 | Antigravity coding agent (Gemini 4 Hydrogen) | Phase 1 implementation: TypeScript Express app, TypeORM migrations/entities, repositories, adapters, unit & integration tests, Docker, CI, docs | Full `src/`, `tests/`, `Dockerfile`, `compose.yaml`, `.github/workflows/ci.yml` | Verified with `npm run typecheck`, `npm run build`, `npm test` (26/26), and `npm run test:integration` (12/12) after catching the TypeORM tuple bug |
| 2026-12-15 | Antigravity coding agent (Gemini 4 Hydrogen) | Phase 2 hardening & production release: security audit, OpenAPI 3.1 + Swagger UI (`/docs`, `/openapi.json`), Neon DB timeout/pool/AggregateError fix, Render+Neon deployment verification & final docs | `src/docs/`, `src/lib/db-error.ts`, updated `env.ts`/`data-source.ts`/`run-migrations.ts`/`server.ts`/`cli/keys.ts`, `docs/ENGINEERING_WALKTHROUGH.md`, `docs/DEMO.md`, `docs/DEPLOYMENT.md`, `README.md`, `DECISIONS.md` | Verified via `@readme/openapi-parser`, `npm run typecheck`, `npm run build`, `38` unit tests + `12` PostgreSQL integration tests (`50/50`), Docker production container run, and live Render+Neon production verification |

## Genuine AI Mistakes, Bugs Caught, and Overrides

1. **Critical Bug Caught by Real PostgreSQL Integration Tests: TypeORM `UPDATE ... RETURNING` Tuple Shape**
   - *What the AI wrote*: In Phase 1, `GatewayRepository.admitRequest()` ran `UPDATE virtual_keys ... RETURNING ...` and checked `if (updated.length === 0)` to detect exhausted or revoked keys. `KeysRepository.revokeKey()` similarly checked `if (updated.length > 0)` to detect whether a row was revoked.
   - *How real DB tests exposed it*: Running `npm run test:integration` against PostgreSQL failed 3 critical budget tests: sequential budget exhaustion returned `200` instead of `429`, 2 concurrent requests (`limit=1`) returned `[200, 200]`, and 20 parallel requests (`limit=5`) admitted all `20` requests instead of `5`. Unit tests had masked this because `tests/unit/gateway-policy.test.ts` mocked `GatewayRepository`.
   - *Root cause confirmed*: Querying `typeorm@0.3.31` directly against `TEST_DATABASE_URL` proved that PostgreSQL raw `UPDATE ... RETURNING` queries return `[rows, affectedRowCount]` — `[[], 0]` for zero matched rows and `[[{...}], 1]` for one matched row. Because `[[], 0].length` is `2`, `updated.length === 0` was always `false`, allowing exhausted keys past admission (and making `revokeKey` always report `'revoked'` even for `'already_revoked'` or `'not_found'`).
   - *Correction & verification*: Created `parsePostgresMutationResult()` in [src/lib/typeorm-result.ts](src/lib/typeorm-result.ts) to validate the `[rows, affected]` shape strictly and fail closed on any mismatch. Updated `admitRequest()`, `finishAttemptOnly()`, `finalizeRequestWithAttempt()`, `finalizeRequestWithoutAttempt()`, and `revokeKey()` to validate both `affected` and `rows.length`. Added regression tests in `tests/unit/typeorm-result.test.ts` and `tests/integration/gateway.integration.test.ts`; all unit tests and all 12 PostgreSQL integration tests passed.

2. **Live Model Behavior Discovery: `openai/gpt-oss-20b` Reasoning Tokens vs `max_tokens`**
   - *What happened*: During Phase 2 controlled live fallback testing with `max_tokens: 64`, Groq returned HTTP `200` but `choices[0].message.content` was empty/missing (`UPSTREAM_INVALID_SCHEMA` -> `502`) because `openai/gpt-oss-20b` spent the 64-token completion budget on internal reasoning before emitting final answer text.
   - *Verification & adjustment*: Re-testing with `max_tokens: 256` (and verifying `max_tokens: 128` default) succeeded with `HTTP 200` and non-empty `content`. Documented this behavior in `README.md` and `docs/DEMO.md`.

3. **Neon Serverless Connectivity & Empty `AggregateError` Diagnostics (`src/db/data-source.ts`, `src/db/run-migrations.ts`, `src/lib/db-error.ts`)**
   - *What happened*: Direct `node-postgres` (`pg`) connected to Neon PostgreSQL `18.7` using `connectionTimeoutMillis: 30000` and `sslmode=verify-full`, whereas TypeORM production migrations failed with an empty error message (`Migration execution failed: `).
   - *Diagnosis*: `src/db/data-source.ts` defaulted to `connectionTimeoutMillis: 3000` and `statement_timeout: 5000` (with `max: 10`), which was tighter than serverless Neon compute wakeup over TLS, and `src/db/run-migrations.ts` only printed `err.message`, hiding nested `AggregateError.errors` / `code` / `cause` fields when `AggregateError.message` was `""`.
   - *Fix & verification*: Increased defaults to `DATABASE_CONNECT_TIMEOUT_MS=30000`, `DATABASE_STATEMENT_TIMEOUT_MS=15000`, and `DATABASE_POOL_MAX=5` via validated `dbEnvSchema`, unified `createDataSourceFromEnv(env)` across server/migrations/CLI, added `formatDatabaseError()` in `src/lib/db-error.ts`, added migration stage logs (`db_initializing`, `db_initialized`, `migrations_running`), and ensured `dataSource.destroy()` runs on failures. Verified with regression tests (`tests/unit/db-error.test.ts`, `tests/unit/data-source.test.ts`, `tests/unit/env.test.ts`) and successful Neon production migration + deployment.

4. **Production Provider Credential Incident & Failed-Attempt Persistence**
   - *What happened*: Initial live production inference on Render failed upstream due to the initial Groq API key configuration, before the credential was updated in Render environment settings.
   - *Observed behavior*: The gateway persisted the failed attempt cleanly with unknown usage and `null` cost (`accounting_complete: false` for incomplete accounting) without leaking the upstream secret or message content. After updating the Groq credential in Render, production `POST /v1/chat/completions` succeeded (`HTTP 200`, `1924 ms`, `79` input tokens, `125` output tokens, `204` total tokens, `fallback_used: false`, `accounting_complete: true`).

5. **Earlier Code-Review Catches (Phase 1 & Phase 2)**
   - Scoped `authMiddleware` explicitly to `/v1/chat/completions` and `/v1/usage` in `src/app.ts` after noticing `/` mounting would turn `404` unknown routes into `401`.
   - Fixed `package.json` dependency versions (`decimal.js@^10.4.3`, `@types/express@^4.17.21`) and added `tsconfig.test.json` so `npm run typecheck` validates `tests/` alongside `src/`.
   - Fixed `src/config/env.ts` and `src/db/data-source.ts` in Phase 2 so `.env` loads automatically in dev without overriding production env vars, `DATABASE_URL` in `production` rejects `_test` databases / `TEST_DATABASE_URL`, and `sslmode=require` is no longer overridden by `ssl: false`.

## How Control Was Maintained Over Critical Paths

- **Secrets & Auth (`src/lib/keys.ts`, `src/middleware/auth.ts`, `src/lib/logger.ts`)**: Verified 256-bit `randomBytes` generation, SHA-256 hex digest persistence, Bearer token length caps, and Pino redaction rules so raw virtual keys, provider keys, and prompts never appear in logs, error responses, or DB tables.
- **Budget Concurrency (`src/repositories/gateway-repository.ts`)**: Verified `admitRequest` wraps the conditional `UPDATE` + `INSERT` in one transaction with zero network I/O, fails closed on unexpected TypeORM tuple shapes, and releases locks before calling providers.
- **Provider & Accounting (`src/providers/openai.ts`, `src/services/gateway.ts`, `src/services/pricing.ts`)**: Verified `redirect: 'error'`, `1 MiB` response byte cap, monotonic deadlines, `decimal.js` arithmetic against the live Groq `79`/`152` token calculation (`0.0000681500` USD), and `null` preservation for missing usage/pricing.

## Personal Reflection (`[YOUR INPUT REQUIRED BEFORE SUBMISSION]`)

> **Note for Rakshit**: Do not leave placeholders or let an AI invent personal anecdotes. Before submitting, fill in these three short items in your own words based on what you personally inspected and learned:

1. **One place you personally overrode or corrected the AI (and why)**:
   - `[TODO (Rakshit): Describe a specific design choice, config edit, or code change you personally chose or pushed back on—for example, selecting Groq openai/gpt-oss-20b, choosing not to build a frontend UI, or verifying the database setup.]`
2. **How you personally verified code you didn't type by hand**:
   - `[TODO (Rakshit): List the files you read line-by-line (e.g. gateway-repository.ts, auth.ts, openai.ts, env.ts) and the local/Docker/live tests you ran yourself.]`
3. **One concept you learned from scratch during this assignment and how you got up to speed**:
   - `[TODO (Rakshit): Explain in your own words one concept you dug into—e.g. PostgreSQL READ COMMITTED row locks on conditional UPDATEs, TypeORM raw driver tuple shapes, or AbortController deadlines.]`
