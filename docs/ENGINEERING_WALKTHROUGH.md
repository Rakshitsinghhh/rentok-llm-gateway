# Engineering Walkthrough & Interview Preparation Guide

> Personal study guide for understanding every file, concept, and failure mode in the RentOk Minimal LLM Gateway from first principles. Every behavior described below matches the actual source code in `src/`.

---

## 1. First-Principles Concept Primer

Before diving into files, here is what each core concept means and why this project uses it:

1. **Express Middleware Lifecycle**: An Express app is a pipeline of functions `(req, res, next)`. Each middleware either finishes the response (`res.json(...)`), mutates `req`/`res` (`req.requestId = ...`), or calls `next(err)` to jump directly to the error handler. Order matters: request ID and JSON parsing run before routes, auth runs only on `/v1/*`, and `notFoundHandler` + `createErrorHandler` run last.
2. **Dependency Injection (DI)**: Instead of `app.ts` hardcoding `new DataSource(...)` or `fetch(...)`, `createApp(deps)` takes `keysRepo`, `gatewayRepo`, `providerRegistry`, and `logger` as function arguments. Production (`server.ts`) passes real PostgreSQL and HTTP adapters; tests pass stub providers or fault-injected repositories without changing production code.
3. **Zod Validation**: TypeScript types disappear at compile time; at runtime, `req.body` and `process.env` are untrusted `unknown` data. Zod parses and validates shapes at runtime (`safeParse`/`parse`), enforcing exact types, ranges, defaults, and `.strict()` unknown-key rejection.
4. **HTTP Bearer Authentication**: Callers send `Authorization: Bearer llmg_<token>` on every protected call. The gateway never accepts keys in URL query strings (which leak into proxy/access logs) and never forwards the virtual key upstream.
5. **Cryptographically Secure Random Keys (`crypto.randomBytes`)**: `Math.random()` is predictable. `crypto.randomBytes(32)` reads 256 bits from the OS CSPRNG, making brute-forcing a `llmg_` key computationally infeasible ($2^{256}$ possibilities).
6. **SHA-256 Hashing**: A one-way deterministic digest. Because `llmg_` keys already have 256 bits of random entropy, hashing with SHA-256 lets us look up keys by an indexed `char(64)` column in sub-millisecond time without ever storing the raw key. (Do **not** use bare SHA-256 for human passwords, which have low entropy and need bcrypt/argon2.)
7. **PostgreSQL Transactions**: An all-or-nothing unit of work (`BEGIN ... COMMIT` / `ROLLBACK`). If `UPDATE virtual_keys` succeeds and `INSERT INTO gateway_requests` fails, PostgreSQL rolls back the increment so budget and request rows never diverge.
8. **Row-Level Locking**: When a PostgreSQL transaction updates a row in `virtual_keys`, PostgreSQL acquires an exclusive lock on **that specific row** until `COMMIT` or `ROLLBACK`. Other keys are not blocked, while concurrent updates to the same key wait in order.
9. **`READ COMMITTED` Isolation**: PostgreSQL's default isolation level. If Transaction B blocks waiting for Transaction A's row lock on `virtual_keys`, once A commits, B **re-evaluates its `WHERE` clause** (`requests_admitted < request_limit`) against A's newly committed values. That is why conditional `UPDATE`s stay race-safe across multiple server processes.
10. **Atomicity & Concurrency**: Checking `requests_admitted < limit` in JavaScript and updating in a second query is a TOCTOU (Time-of-Check to Time-of-Use) race. Combining check + increment in one SQL `UPDATE ... WHERE ... RETURNING` makes admission indivisible.
11. **TypeORM Query Results**: In `typeorm@0.3.31` with `pg`, `SELECT` returns `Row[]`, whereas raw `UPDATE`/`DELETE` (even with `RETURNING`) returns `[Row[], affectedCount]`. `parsePostgresMutationResult()` enforces this exact tuple shape and fails closed if unexpected.
12. **Connection Pooling**: Opening a fresh TCP+TLS PostgreSQL connection per HTTP request takes tens of milliseconds. `pg` maintains a conservative pool (`DATABASE_POOL_MAX=5` by default) with `connectionTimeoutMillis: 30000` (giving serverless databases like Neon time to wake) and `statement_timeout: 15000` so requests reuse warm connections and fail cleanly if the DB stalls.
13. **Async/Await & Network I/O**: Node.js runs JS on a single event loop. While `await fetch(...)` waits for Groq over HTTPS, Node handles other incoming HTTP requests—which is precisely why concurrent requests on the same key can overlap in memory and why DB locks are needed.
14. **`AbortController` & Monotonic Deadlines**: `AbortController` cancels an in-flight `fetch` when a timer fires. Using `performance.now()` (monotonic clock unaffected by NTP clock jumps) ensures `attempt1 + fallback + DB writes` stay inside `REQUEST_DEADLINE_MS` (`35s`).
15. **Provider Abstractions**: `ProviderAdapter` (`complete(input, signal)`) hides upstream URL, auth header, response parsing, and error classification behind one interface, so `GatewayService` works identically with Groq, NVIDIA, or deterministic test stubs.
16. **Retry & Fallback Policies**: Retrying the *same* POST after a timeout risks double-charging if the provider completed work. Failing over *at most once* to a *different* provider on retryable errors (`429`/`5xx`/`timeout`/`malformed`) balances availability against bounded cost, while `400`/`401`/`403`/`404`/`422` fail fast (`502`).
17. **Decimal Arithmetic (`decimal.js`)**: Binary IEEE-754 floats (`0.1 + 0.2 = 0.30000000000000004`) accumulate rounding errors on financial values. `decimal.js` + PostgreSQL `numeric(20, 10)` preserve exact base-10 precision (`"0.0000681500"`).
18. **Usage Accounting**: Financial truth lives in `provider_attempts` and `gateway_requests`, not Pino logs. Missing tokens or unverified prices stay `null` (`accounting_complete = false`), never silently coerced to `0`.
19. **OpenAPI 3.1 & Swagger UI**: OpenAPI is a machine-readable JSON contract (`/openapi.json`); Swagger UI (`/docs`) renders an interactive explorer from local `swagger-ui-dist` assets without hardcoding credentials or external CDNs.
20. **Docker Containers**: Multi-stage `Dockerfile` builds TypeScript in `builder`, installs production-only packages in `prod-deps`, and runs `node dist/server.js` as non-root user `gateway` with zero `.env` or source files inside the runtime image.
21. **Database Persistence**: Containers are ephemeral; PostgreSQL volumes (`pg_data` locally or managed RDS/Neon/Azure Postgres in production) live outside the app container so restarts preserve keys, budgets, and usage logs.
22. **HTTPS & Secret Management**: TLS encrypts virtual keys and provider keys in transit (`PRIMARY_BASE_URL` must be `https://` in prod; `DATABASE_SSL=true` verifies DB certs). Secrets live in host secret stores / ignored `.env`, never in Git or Docker images.
23. **Continuous Integration (CI)**: `.github/workflows/ci.yml` spins up a clean PostgreSQL 16 service container on every push/PR and runs `typecheck`, unit tests, real DB integration tests, `build`, and `docker build`.
24. **Unit vs. Integration Testing**: Unit tests (`tests/unit`) isolate schemas, pricing, crypto, adapter HTTP mapping, and service policy with fast fakes. Integration tests (`tests/integration`) hit the real Express app + real PostgreSQL to prove row locks, transaction rollbacks, and SQL CTE queries actually work.

---

## 2. File-by-File Source Breakdown

| File | Why It Exists | Input | Output | Callers | Dependencies | Failures Handled | What Breaks If Removed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `src/server.ts` | Process entrypoint: loads env, connects DB, checks migrations, binds HTTP, drains on `SIGTERM` | `process.env`, OS signals | Listening HTTP server + exit codes | `node dist/server.js`, `tsx watch` | `env.ts`, `data-source.ts`, `app.ts`, `registry.ts`, `logger.ts` | Startup env/DB/migration errors; 10s shutdown drain timeout | App cannot boot or shut down cleanly |
| `src/app.ts` | Pure Express app factory without `listen()` so Supertest can test HTTP directly | `AppDependencies` | Configured `Express` instance | `server.ts`, tests | `express`, middleware, routers, `GatewayService`, `swagger.ts` | Body > 64 KiB (`413`), malformed JSON (`400`), unknown routes (`404`) | No HTTP routing or middleware pipeline |
| `src/config/env.ts` | Validates all config at boot and enforces dev `.env` precedence, DB pool/timeout bounds, and prod safety rules | `process.env` (or test env map) | Validated `AppEnv` or `DbEnv` | `server.ts`, `run-migrations.ts`, `keys.ts` | `zod`, `node:fs`, `node:path` | Missing keys, non-HTTPS prod URLs, `deadline <= timeout`, test DB in prod | Misconfigured app boots silently and fails at runtime |
| `src/config/models.ts` | Public alias (`gateway-chat`) and verified per-model USD pricing table | `(provider, modelId)` | `ModelPriceEntry \| null` | `gateway.ts`, `openapi.ts` | `zod` | Unverified models return `null` (unknown cost) | Cost estimation breaks or invents zero prices |
| `src/db/data-source.ts` | Configures TypeORM pool (`createDataSourceFromEnv`), explicit entity/migration lists, and TLS verification | `DbEnv` / `DataSourceOptionsInput` | TypeORM `DataSource` | `server.ts`, `run-migrations.ts`, `keys.ts`, integration tests | `typeorm`, `pg`, entities, migrations | Pending migrations (`verifyMigrationsApplied`), DB connection/statement timeouts, `sslmode` verification | No DB connectivity or schema verification |
| `src/db/run-migrations.ts` | Standalone release migration runner with stage logging and cleanup | `loadDbEnv()` | Applied migrations + JSON progress logs | `npm run migration:run` / `migration:run:prod` | `env.ts`, `data-source.ts`, `db-error.ts` | Reports `db_initializing` vs `migrations_running`, destroys pool on error, logs sanitized `AggregateError` details | Schema cannot be migrated before traffic |
| `src/db/migrations/1734200000000-initial-schema.ts` | Defines `virtual_keys`, `gateway_requests`, `provider_attempts` + CHECK constraints & indexes | `QueryRunner` | Database tables & constraints | `runMigrations()` | `typeorm` | Enforces DB-level invariants (`requests_admitted <= request_limit`) | Tables do not exist |
| `src/entities/*.ts` | TypeORM entity definitions matching migration columns | — | Entity metadata | `data-source.ts`, `KeysRepository` | `typeorm` | — | TypeORM metadata / `KeysRepository.createKey` breaks |
| `src/lib/db-error.ts` | Formats DB errors (`AggregateError`, `cause`, `code`) while redacting connection URI credentials | `unknown` error | Sanitized `FormattedDatabaseError` | `run-migrations.ts`, `server.ts`, `cli/keys.ts` | — | Surfaces empty-message `AggregateError` causes without leaking DB passwords | Cold-start/TLS DB failures hide root causes or leak URIs |
| `src/lib/errors.ts` | Canonical error class and JSON error envelope (`{ error: { code, message, request_id } }`) | `status`, `code`, `message`, `requestId` | `GatewayHttpError` / JSON body | Middleware, routes, `GatewayService` | — | Guarantees consistent sanitized error shape | Inconsistent or leaking error payloads |
| `src/lib/keys.ts` | Cryptographic virtual key generation, SHA-256 hashing, Bearer header parsing | `rawKey` or `Authorization` header | `GeneratedVirtualKey`, `keyHash`, `token \| null` | `keys-repository.ts`, `auth.ts` | `node:crypto` | Rejects missing, Basic, non-`llmg_`, >128-char, or array headers | Weak/unhashed keys or broken auth parsing |
| `src/lib/logger.ts` | Pino structured JSON logger with sensitive field redaction | Log level | Configured `Logger` | `server.ts`, `app.ts` | `pino` | Redacts auth headers, API keys, DB URLs, and message contents | Secrets or prompts leak into container logs |
| `src/lib/typeorm-result.ts` | Parses TypeORM PostgreSQL `[rows, affected]` mutation tuples | Raw query output | `{ rows, affected }` | `gateway-repository.ts`, `keys-repository.ts` | — | Throws (fails closed) on unexpected driver shapes | Silent admission/revocation bypass bugs |
| `src/middleware/request-id.ts` | Assigns a fresh server UUID per HTTP call and sets `X-Request-Id` | Incoming `req` | `req.requestId` + response header | `app.ts` | `node:crypto` | Prevents client-spoofed/colliding request UUIDs | Missing `X-Request-Id` and DB PK collisions |
| `src/middleware/auth.ts` | Validates Bearer token, hashes it, looks up active key in DB | `req.headers.authorization` | `req.authenticatedKey` or `401`/`503` | `app.ts` (`/v1/chat/completions`, `/v1/usage`) | `keys.ts`, `KeysRepository`, `errors.ts` | Distinguishes `401` invalid/revoked key from `503` DB outage | Unauthenticated access to LLM & usage |
| `src/middleware/error-handler.ts` | Central JSON error & 404 handler | Thrown/forwarded `err` | Sanitized JSON HTTP response | `app.ts` | `errors.ts`, `pino` | Maps Express `413` oversize and `400` malformed JSON without HTML | Express returns HTML stack traces or leaks internals |
| `src/schemas/chat.ts` | Strict Zod contract and shared numeric limit constants for `POST /v1/chat/completions` | `req.body` | Typed `ChatCompletionRequest` | `routes/chat.ts`, `docs/openapi.ts` | `zod`, `models.ts` | Rejects unknown fields, `stream: true`, `>8000` chars, bad ranges | Unbounded prompts, tools, or streaming accepted |
| `src/routes/health.ts` | Implements `GET /health` (process) and `GET /ready` (DB `SELECT 1`) | HTTP GET | `200` or `503` JSON | `app.ts` | `errors.ts` | Bounded DB readiness timeout -> `503` | Load balancers cannot probe readiness |
| `src/routes/chat.ts` | Thin HTTP controller for `POST /v1/chat/completions` | `req.authenticatedKey`, `req.body` | `200` `ChatCompletionResponse` | `app.ts` | `schemas/chat.ts`, `GatewayService`, `errors.ts` | Maps Zod issues to `400 INVALID_REQUEST` | Chat endpoint unavailable |
| `src/routes/usage.ts` | Thin HTTP controller for `GET /v1/usage` | `req.authenticatedKey.id` | `200` `KeyUsageSummary` | `app.ts` | `GatewayRepository`, `errors.ts` | `503` DB error, `401` if revoked mid-flight | Callers cannot inspect budget/spend |
| `src/repositories/keys-repository.ts` | DB CRUD for virtual keys (`findActiveByHash`, `createKey`, `revokeKey`) | Key hash / name+limit / UUID | `ActiveKeyRecord`, `CreatedKeyResult`, revoke status | `auth.ts`, `cli/keys.ts` | `typeorm`, `keys.ts`, `typeorm-result.ts` | Validates limits/names, parses `[rows, affected]` on revoke | Cannot issue, verify, or revoke keys |
| `src/repositories/gateway-repository.ts` | Atomic budget admission, attempt lifecycle writes, readiness check, and CTE usage query | `keyId`, `requestId`, attempt fields | `AdmissionResult`, `attemptId`, `KeyUsageSummary` | `GatewayService`, `routes/usage.ts`, `health.ts` | `typeorm`, `typeorm-result.ts` | Serializes concurrent admissions, enforces `affected === 1`, prevents fallback double-counting | Race conditions, unlogged spend, or wrong usage totals |
| `src/providers/types.ts` | Provider adapter interface and typed `ProviderError` taxonomy (`incomplete_output`, `malformed`, etc.) | `ChatInput`, `AbortSignal` | `ProviderResult` or `ProviderError` | `openai.ts`, `demo.ts`, `registry.ts`, `gateway.ts` | `schemas/chat.ts` | Preserves `inputTokens`, `outputTokens`, `returnedModel`, `finishReason` on errors | Provider coupling inside business logic |
| `src/providers/demo.ts` | Credential-free deterministic local demo adapter (`PRIMARY_PROVIDER=demo`, non-production only) | `ChatInput`, `AbortSignal` | Simulated `[DEMO MODE - SIMULATED RESPONSE]` + synthetic tokens | `registry.ts`, tests | `types.ts` | Respects `AbortSignal` timeouts without external I/O | Local demo mode cannot run without API keys |
| `src/providers/openai.ts` | Shared `fetch` OpenAI-compatible adapter with `redirect: 'error'`, `1 MiB` read cap, and independent usage extraction | `OpenAICompatibleAdapterConfig` | `ProviderResult` | `registry.ts` | `zod`, `types.ts` | Sends `reasoning_effort: 'low'` only for `groq:openai/gpt-oss-20b`; preserves usage on empty `finish_reason='length'` | Cannot call Groq/NVIDIA or safely handle reasoning exhaustion |
| `src/providers/registry.ts` | Builds primary (`OpenAICompatibleAdapter` or `DemoProviderAdapter`) + optional fallback | `AppEnv` | `{ primary, fallback }` | `server.ts` | `openai.ts`, `demo.ts`, `env.ts` | Explicitly blocks demo provider in `NODE_ENV=production` | No provider wiring |
| `src/services/pricing.ts` | Exact `decimal.js` USD cost calculation and rate snapshotting | `inputTokens`, `outputTokens`, `ModelPriceEntry \| null` | `AttemptAccounting` | `gateway.ts` | `decimal.js`, `models.ts` | Keeps missing tokens/prices `null` instead of `0` | Float rounding errors or zeroed unknown costs |
| `src/services/gateway.ts` | Core workflow: admission -> attempt 1 -> optional fallback -> atomic finalization | `requestId`, `keyId`, `ChatCompletionRequest` | `ChatCompletionResponse` or `GatewayHttpError` | `routes/chat.ts` | `GatewayRepository`, `ProviderRegistry`, `pricing.ts`, `errors.ts` | Deadline exhaustion, DB failures before/after inference, sanitized error mapping | No budget/fallback orchestration |
| `src/docs/openapi.ts` & `src/docs/swagger.ts` | OpenAPI `3.1.0` spec builder + local Swagger UI router (`/openapi.json`, `/docs`) | Package version + schema constants | OpenAPI JSON & Swagger HTML/assets | `app.ts` | `swagger-ui-express`, `schemas/chat.ts`, `models.ts` | `DOCS_ENABLED=false` disables docs; unsafe UI options turned off | No interactive `/docs` or `/openapi.json` |
| `src/cli/keys.ts` | Operator CLI for `keys:create` and `keys:revoke` | CLI flags (`--name`, `--limit`, `--id`) | JSON key summary (raw key printed once) | `npm run keys:create` / `keys:revoke` | `zod`, `env.ts`, `data-source.ts`, `keys-repository.ts` | Rejects bad UUIDs or negative limits | Operators cannot manage keys without manual SQL |

---

## 3. End-to-End Request Lifecycle Diagrams

### Scenario 1: Successful Chat Completion
```mermaid
sequenceDiagram
    actor Client
    participant MW as Express Middleware
    participant Auth as Auth Middleware
    participant Chat as Chat Route + Zod
    participant Repo as GatewayRepository (PG)
    participant Svc as GatewayService
    participant LLM as Primary Provider (Groq)

    Client->>MW: POST /v1/chat/completions (Bearer llmg_...)
    MW->>MW: Assign UUID requestId + parse <=64KiB JSON
    MW->>Auth: Forward request
    Auth->>Repo: SELECT id FROM virtual_keys WHERE key_hash=$1 AND active=TRUE
    Repo-->>Auth: Key UUID
    Auth->>Chat: Attach req.authenticatedKey
    Chat->>Chat: Validate gateway-chat schema
    Chat->>Svc: completeChat(requestId, keyId, payload)
    Svc->>Repo: TX: UPDATE virtual_keys (+1) + INSERT gateway_requests ('pending')
    Repo-->>Svc: { admitted: true }
    Svc->>Repo: INSERT provider_attempts (attempt_no=1, status='started')
    Repo-->>Svc: attemptId
    Svc->>LLM: POST /chat/completions (stream=false, AbortSignal)
    LLM-->>Svc: 200 OK (content + prompt/completion tokens)
    Svc->>Repo: TX: UPDATE provider_attempts ('succeeded') + UPDATE gateway_requests ('succeeded')
    Repo-->>Svc: Committed
    Svc-->>Client: 200 JSON (X-Request-Id, usage, gateway.fallback_used=false)
```

### Scenario 2: Invalid or Revoked Virtual Key
```mermaid
sequenceDiagram
    actor Client
    participant Auth as Auth Middleware
    participant Repo as KeysRepository (PG)
    participant Err as Error Handler

    Client->>Auth: POST /v1/chat/completions (missing / unknown / revoked key)
    alt Missing or malformed Bearer header
        Auth->>Err: GatewayHttpError(401, INVALID_API_KEY)
    else Syntactically valid llmg_ token
        Auth->>Repo: SHA-256(token) -> SELECT ... WHERE key_hash=$1 AND active=TRUE
        Repo-->>Auth: null (not found or active=false)
        Auth->>Err: GatewayHttpError(401, INVALID_API_KEY)
    end
    Err-->>Client: 401 {"error":{"code":"INVALID_API_KEY",...}} (0 provider calls, 0 admissions)
```

### Scenario 3: Exhausted Budget
```mermaid
sequenceDiagram
    actor Client
    participant Svc as GatewayService
    participant Repo as GatewayRepository (PG)

    Client->>Svc: POST /v1/chat/completions (valid active key, admitted == limit)
    Svc->>Repo: TX: UPDATE virtual_keys SET requests_admitted+1 WHERE active AND admitted < limit RETURNING ...
    Repo-->>Svc: [[], 0] (0 rows updated)
    Repo->>Repo: SELECT active FROM virtual_keys WHERE id=$1
    Repo-->>Svc: { active: true } -> ROLLBACK -> { admitted: false, reason: 'budget_exceeded' }
    Svc-->>Client: 429 {"error":{"code":"BUDGET_EXCEEDED","message":"Request allowance exhausted."}}
```

### Scenario 4: Two Simultaneous Requests Competing for One Remaining Unit
```mermaid
sequenceDiagram
    participant ReqA as Request A
    participant ReqB as Request B
    participant PG as PostgreSQL (READ COMMITTED)
    participant LLM as Upstream Provider

    Note over PG: virtual_keys: limit=1, requests_admitted=0
    par Concurrent HTTP calls
        ReqA->>PG: BEGIN; UPDATE virtual_keys SET admitted=admitted+1 WHERE admitted < 1
        ReqB->>PG: BEGIN; UPDATE virtual_keys SET admitted=admitted+1 WHERE admitted < 1
    end
    Note over PG: ReqA acquires row lock; ReqB blocks waiting on the row
    PG-->>ReqA: [[{admitted: 1}], 1]
    ReqA->>PG: INSERT gateway_requests ('pending'); COMMIT
    Note over PG: ReqA commits; ReqB wakes up & rechecks WHERE (1 < 1 is FALSE)
    PG-->>ReqB: [[], 0]
    ReqB->>PG: SELECT active -> true; ROLLBACK
    ReqB-->>ReqB: Return 429 BUDGET_EXCEEDED (0 LLM calls)
    ReqA->>LLM: Call upstream provider once -> 200 OK
```

### Scenario 5: Primary Provider Failure and Fallback Success
```mermaid
sequenceDiagram
    participant Svc as GatewayService
    participant Repo as GatewayRepository (PG)
    participant P1 as Primary Provider
    participant P2 as Fallback Provider

    Svc->>Repo: startAttempt(attempt_no=1, provider=P1)
    Svc->>P1: POST /chat/completions
    P1-->>Svc: 503 or Timeout (retryable=true)
    Svc->>Svc: Check fallback != null && deadline headroom > reserve
    Svc->>Repo: finishAttemptOnly(attempt1, status='failed', estimated_cost_usd=null)
    Svc->>Repo: startAttempt(attempt_no=2, provider=P2)
    Svc->>P2: POST /chat/completions
    P2-->>Svc: 200 OK + usage
    Svc->>Repo: TX: finalize attempt2 ('succeeded') + request ('succeeded', final_attempt_no=2)
    Svc-->>Svc: Return 200 JSON (fallback_used=true, accounting_complete=false)
```

### Scenario 6: Database Failure After a Provider Call
```mermaid
sequenceDiagram
    actor Client
    participant Svc as GatewayService
    participant Repo as GatewayRepository (PG)
    participant LLM as Primary Provider

    Svc->>Repo: admitRequest -> OK (requests_admitted incremented, request='pending')
    Svc->>Repo: startAttempt(1) -> OK (attempt='started')
    Svc->>LLM: POST /chat/completions
    LLM-->>Svc: 200 OK (model already billed upstream)
    Svc->>Repo: finalizeRequestWithAttempt(...)
    Repo--xSvc: DB Connection Error!
    Note over Svc: NEVER retry provider or call fallback on post-provider DB failure
    Svc-->>Client: 503 SERVICE_UNAVAILABLE (pending/started row visible in /v1/usage later)
```

### Scenario 7: Virtual Key Creation and Revocation
```mermaid
flowchart LR
    A["CLI: npm run keys:create -- --name reviewer --limit 20"] --> B["Generate 32 random bytes -> llmg_<base64url>"]
    B --> C["Compute SHA-256 hex digest + 12-char prefix"]
    C --> D["INSERT into virtual_keys (never store raw key)"]
    D --> E["Print raw key to stdout ONCE"]
    F["CLI: npm run keys:revoke -- --id <uuid>"] --> G["UPDATE virtual_keys SET active=FALSE, revoked_at=now() WHERE id=$1 AND active=TRUE RETURNING id"]
    G --> H{"parsePostgresMutationResult"}
    H -->|affected=1| I["Return status: revoked"]
    H -->|affected=0| J["SELECT id -> already_revoked or not_found"]
```

### Scenario 8: Usage Retrieval and Cost Calculation
```mermaid
flowchart TD
    A["GET /v1/usage (Bearer llmg_...)"] --> B["Auth Middleware: verify active=TRUE (exhausted keys allowed)"]
    B --> C["GatewayRepository.getKeyUsage(keyId)"]
    C --> D["Single SQL query with 3 independent CTEs: key_row, req_agg, att_agg"]
    D --> E["key_row: limit, admitted, remaining = max(0, limit - admitted)"]
    D --> F["req_agg: count succeeded / failed / pending without joining attempts"]
    D --> G["att_agg: sum input/output tokens + estimated_cost_usd; count unknown usage/cost"]
    E & F & G --> H["accounting_complete = (pending=0 AND started=0 AND unknown_usage=0 AND unknown_cost=0)"]
    H --> I["Return 200 JSON snapshot (known_estimated_cost_usd as 10-decimal string)"]
```

---

## 4. Technical Interview Questions & Answers (35 Questions)

### Architecture & Design
1. **Why build a separate LLM gateway instead of letting each app call Groq or NVIDIA directly?**
   Because handing upstream API keys to client apps leaks credentials, prevents centralized revocation, and makes per-client spend caps impossible to enforce reliably.
2. **Why Node.js, TypeScript, and Express instead of Python/FastAPI or microservices?**
   This workload is I/O-bound HTTP orchestration and database correctness rather than numerical ML compute; Express + strict TypeScript matches RentOk's documented stack and keeps deployment to one process and one database.
3. **Why did you cut streaming (SSE) from v1?**
   Streaming complicates upstream size bounding, mid-stream error mapping after HTTP 200 headers are flushed, and atomic token/cost persistence; non-streaming guarantees clean accounting and predictable failure modes.
4. **Why not store budgets or rate counters in Redis?**
   PostgreSQL already holds the durable audit trail (`virtual_keys`, `gateway_requests`, `provider_attempts`). Using one atomic transaction in PostgreSQL eliminates dual-write drift between Redis and Postgres.
5. **What is the difference between `model: "gateway-chat"` and `gateway.upstream_model`?**
   `gateway-chat` is a stable public alias clients target; the gateway maps it server-side to the configured model (e.g., `openai/gpt-oss-20b`), letting operators swap providers/models without breaking callers.

### Security & Virtual Keys
6. **How are virtual API keys generated and stored?**
   `crypto.randomBytes(32)` encoded as `base64url` with a `llmg_` prefix (`src/lib/keys.ts`), hashed via SHA-256 (`char(64)` hex), with only the digest and 12-char `key_prefix` persisted.
7. **Why is SHA-256 safe for API keys when it is unsafe for human passwords?**
   Human passwords are low-entropy and vulnerable to rainbow/dictionary attacks, requiring slow salted KDFs like Argon2. `256`-bit CSPRNG keys cannot be brute-forced offline, making fast SHA-256 lookups safe.
8. **What happens if a caller passes a virtual key in a query string like `?key=...`?**
   Rejected with `401 INVALID_API_KEY`; `extractBearerToken` only reads `req.headers.authorization` so secrets stay out of URLs and access logs.
9. **How do you prevent SSRF or credential leakage to untrusted upstream URLs?**
   Upstream base URLs come strictly from validated operator env vars (`https://` enforced in production), unknown request fields are rejected by Zod `.strict()`, and `fetch` uses `redirect: 'error'`.
10. **What prevents secrets or prompts from appearing in logs or error responses?**
    Pino configures explicit `redact` paths (`authorization`, `apiKey`, `DATABASE_URL`, `messages`, `content`), logs only metadata (`requestId`, `keyId`, `status`, `latencyMs`), and `error-handler.ts` returns sanitized codes only.
11. **Why is `GET /v1/usage` still allowed when a key's budget is exhausted, but denied when revoked?**
    An exhausted key is still an active legitimate client checking its remaining quota (`0`) and spend; a revoked key is security-disabled (`active = FALSE`) and must be locked out immediately (`401`).

### Database, Transactions & Concurrency
12. **Walk through what happens if two requests arrive at the exact same millisecond with `limit=1, admitted=0`.**
    Both start transactions and run the conditional `UPDATE virtual_keys`. PostgreSQL locks the row for the first transaction; the second blocks. After the first commits `admitted=1`, the second re-evaluates `requests_admitted < request_limit` under `READ COMMITTED`, matches 0 rows (`[[], 0]`), rolls back, and returns `429`.
13. **What was the TypeORM bug you hit during integration testing?**
    In `typeorm@0.3.31` with `pg`, raw `UPDATE ... RETURNING` returns `[rows, affected]` (`[[], 0]` for 0 rows), whose outer `.length` is `2`. Checking `updated.length === 0` bypassed budget blocking until we added `parsePostgresMutationResult()`.
14. **Why not hold the database transaction open while waiting for the LLM HTTP call?**
    LLM calls take seconds; holding a transaction open would lock the `virtual_keys` row and pin a pool connection (`DATABASE_POOL_MAX=5` by default), causing head-of-line blocking and pool exhaustion under load.
15. **What happens if `UPDATE virtual_keys` succeeds, then `INSERT INTO gateway_requests` fails?**
    Both execute inside `dataSource.transaction(...)` in `admitRequest()`, so PostgreSQL rolls back the increment, `requests_admitted` remains unchanged, and no upstream call happens (`503`).
16. **Why does `GET /v1/usage` use three separate CTEs instead of joining `gateway_requests` and `provider_attempts` directly?**
    A request with a fallback has **two** `provider_attempts` rows. Joining them directly and counting `gateway_requests.status` would double-count that request's `succeeded`/`failed` tally.
17. **Why is `synchronize: false` enforced in `TypeORM`?**
    Auto-sync in production can drop/alter columns unexpectedly on boot or race across replicas. Migrations run explicitly once before traffic (`npm run migration:run:prod`).
18. **What happens if a key is revoked *after* auth middleware passes, right before `admitRequest()`?**
    `admitRequest()` checks `AND active = TRUE` inside the `UPDATE` and re-checks `active` if 0 rows match, returning `inactive_or_missing` -> `401`.

### Budgets, Pricing & Accounting
19. **Why do failed admitted requests consume budget instead of being refunded?**
    To prevent refund race conditions and guarantee `total_attempts <= 2 * request_limit` even during upstream outages. It is the most debatable tradeoff and is documented in `DECISIONS.md`.
20. **Why use `decimal.js` and `numeric(20, 10)` instead of JavaScript `number`?**
    JavaScript `number` is IEEE-754 binary floating-point and loses exact base-10 precision; `decimal.js` computes exact decimal strings like `"0.0000681500"`.
21. **How do you prevent historical usage reports from changing if model pricing is updated later?**
    Each `provider_attempts` row snapshots `input_rate`, `output_rate`, `pricing_ref`, and `estimated_cost_usd` at execution time.
22. **Why store `null` instead of `0` when usage or pricing is missing?**
    `0` falsely claims zero cost; `null` triggers `unknown_usage_attempts` / `unknown_cost_attempts` and flips `accounting_complete` to `false`.
23. **Why did `openai/gpt-oss-20b` fail when `finish_reason="length"` produced empty `content`, and how did you fix it?**
    It is a reasoning model whose chain-of-thought consumes `max_tokens`; if tokens run out before visible `content` starts, `content` is `""`. We updated `src/providers/openai.ts` to validate `usage` independently of `content`, throw a dedicated `incomplete_output` error (`UPSTREAM_EMPTY_COMPLETION_LENGTH` -> sanitized `502` or fallback) without exposing `message.reasoning`, send `reasoning_effort: 'low'` strictly for `groq:openai/gpt-oss-20b`, and persist known tokens + cost on the failed attempt via `computeAccountingForOutcome()`.

### Resilience, Timeouts & Failure Modes
24. **Why do you never automatically retry the same provider after a timeout?**
    A socket timeout does not prove the upstream model aborted work—retrying the same `POST` risks silent double billing.
25. **When does fallback trigger, and when does it fail fast?**
    Fallback runs at most once on `timeout`, `transport`, `429`, `5xx`, or malformed `2xx` (if enabled, attempt 1 failed write succeeded, and deadline headroom remains). `400`/`401`/`403`/`404`/`422` fail fast with `502`.
26. **What happens if the database goes down *after* the provider returns `200 OK`?**
    `finalizeRequestWithAttempt` throws, `GatewayService` logs the failure and returns `503 SERVICE_UNAVAILABLE`—and **never** calls the fallback provider to recover from a DB logging failure.
27. **What happens if the Node process is `SIGKILL`ed mid-inference?**
    The request stays `status = 'pending'` and its attempt stays `status = 'started'`. On restart, there is no automatic replay, and `/v1/usage` flags `accounting_complete: false`.
28. **How do `PROVIDER_TIMEOUT_MS` and `REQUEST_DEADLINE_MS` interact?**
    `env.ts` enforces `REQUEST_DEADLINE_MS > PROVIDER_TIMEOUT_MS`. Each attempt uses `min(providerTimeoutMs, remainingBudgetMs)` against a monotonic `performance.now()` deadline minus DB write reserve (`dbWriteReserveMs`).
29. **What prevents an upstream server from OOM-ing the gateway with a 100 MB response?**
    `readBoundedText()` in `src/providers/openai.ts` streams chunks via `response.body.getReader()` and cancels/throws `UPSTREAM_RESPONSE_TOO_LARGE` as soon as bytes exceed `1 MiB`.

### OpenAPI, Docker & Deployment
30. **Why serve Swagger UI assets locally instead of from a CDN, and why disable `persistAuthorization`?**
    Local `swagger-ui-dist` assets eliminate third-party supply-chain/network dependencies; disabling `persistAuthorization`, `validatorUrl`, and `queryConfigEnabled` avoids leaking keys in `localStorage` or external validator requests.
31. **How does `npm run typecheck` catch issues in tests that `npm run build` ignores?**
    `tsconfig.json` excludes `tests/` so `dist/` only contains app code, whereas `tsconfig.test.json` extends it to include `tests/` for `tsc --noEmit`.
32. **Why does `Dockerfile` use three stages (`builder`, `prod-deps`, `runtime`) and run as user `gateway`?**
    Shipping TypeScript compilers and devDependencies bloats the image and expands attack surface; running as non-root `gateway` enforces least privilege.
33. **How do database migrations run safely when deploying multiple replicas?**
    Run `npm run migration:run:prod` once as a pre-deploy/release command before switching traffic, rather than auto-migrating on container boot (`migrationsRun: false`).
34. **What does `env.ts` check in `NODE_ENV=production` to prevent misconfiguration?**
    It rejects `http://` upstream URLs, ignores `.env`, rejects `DATABASE_URL` matching `TEST_DATABASE_URL` or ending in `_test`, and requires `REQUEST_DEADLINE_MS > PROVIDER_TIMEOUT_MS`.
35. **If given one more week, what would you build first and why?**
    First, client `Idempotency-Key` deduplication and a stale-attempt reconciler; second, worst-case USD cost pre-reservation and settlement; third, per-minute RPM/TPM rate limiting and circuit breakers.
