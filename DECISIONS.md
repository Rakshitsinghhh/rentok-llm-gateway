# Architecture & Engineering Decisions

## What Was Built (3–4 Sentences)

This repository implements a minimal, production-hardened LLM gateway in Node.js, TypeScript, Express, TypeORM, and PostgreSQL (`src/`), deployed on Render with Neon PostgreSQL 18.7 (`https://rentok-llm-gateway-0vgp.onrender.com`). Callers authenticate with gateway-issued `llmg_...` virtual keys whose SHA-256 digests are stored in PostgreSQL, while upstream provider credentials stay exclusively server-side. Each admitted `POST /v1/chat/completions` call atomically consumes one unit of a key's lifetime request cap in PostgreSQL, records durable logical-request and attempt-level token/cost rows, enforces bounded per-attempt timeouts and an overall request deadline, and optionally performs one bounded fallback on eligible transient failures. Interactive OpenAPI 3.1 documentation is exposed at `/docs/` and `/openapi.json`, and the deployed gateway is verified with live Groq `openai/gpt-oss-20b` inference (`FALLBACK_ENABLED=false` in production), `38` unit tests, and `12` real PostgreSQL integration tests.

## Moving Parts & Request Lifecycle

```text
Caller
  │ HTTPS + Bearer llmg_<token>
  ▼
[1] Express Middleware (request-id -> 64 KiB JSON parser -> Bearer auth SHA-256 lookup)
  │ invalid/revoked key -> 401 INVALID_API_KEY (0 budget consumed)
  │ malformed/oversized -> 400 / 413 (0 budget consumed)
  ▼
[2] Zod Request Validation (schemas/chat.ts: model='gateway-chat', stream=false, <=8,000 chars)
  │ invalid schema -> 400 INVALID_REQUEST (0 budget consumed)
  ▼
[3] Atomic Budget Admission (GatewayRepository.admitRequest)
  │ BEGIN; UPDATE virtual_keys ... WHERE active=TRUE AND requests_admitted < request_limit RETURNING ...
  │ 0 rows -> lookup active flag -> 401 (revoked) or 429 BUDGET_EXCEEDED
  │ 1 row  -> INSERT gateway_requests (status='pending'); COMMIT
  ▼
[4] Primary Attempt (startAttempt -> OpenAICompatibleAdapter.complete outside any DB transaction)
  │ DB write fails before call -> 503 SERVICE_UNAVAILABLE (0 upstream calls)
  │ Primary 200 valid -> finalizeRequestWithAttempt (1 tx) -> 200 JSON
  │ Primary 4xx config error -> finalizeRequestWithAttempt (failed) -> 502 fail-fast
  │ Primary retryable error + fallback enabled + deadline headroom left:
  │   -> finishAttemptOnly (failed) -> startAttempt(2) -> Fallback provider
  │   -> finalizeRequestWithAttempt -> 200 JSON (fallback_used=true) or mapped 502/503/504
  ▼
[5] GET /v1/usage (single aggregated CTE query across virtual_keys, gateway_requests, provider_attempts)
```

## Key Architectural Decisions

### 1. Why Node.js, TypeScript, Express, and PostgreSQL (Modular Monolith)
- *Options considered*: Python/FastAPI, Next.js full-stack, microservices + Redis, or a single TypeScript Express process backed by PostgreSQL.
- *Chosen*: Modular TypeScript Express monolith with TypeORM (`synchronize: false`) and parameterized raw SQL for concurrency-critical paths.
- *Tradeoff*: HTTP routing and upstream orchestration share one process (so heavy traffic scales by running multiple stateless replicas behind a load balancer rather than scaling components independently), in exchange for zero distributed cache/queue failure modes, alignment with RentOk's TypeScript/PostgreSQL stack, and fast weekend operability.

### 2. Why Non-Streaming Responses
- *Options considered*: SSE streaming passthrough vs strict non-streaming JSON responses.
- *Chosen*: Non-streaming only (`stream` omitted or `false`; `stream: true` rejected with `400`).
- *Tradeoff*: Callers wait for the complete response instead of receiving incremental tokens, in exchange for straightforward response schema validation, a hard `1 MiB` upstream response byte cap, clean error status mapping before headers are sent, and atomic post-completion usage persistence without handling mid-stream client disconnects.

### 3. Why Request-Based Lifetime Budgeting Instead of Strict Token or Monetary Caps
- *Options considered*: Hard USD cost cap, token cap, or lifetime admitted-request cap.
- *Chosen*: Lifetime request-count cap (`requests_admitted < request_limit`) combined with strict input limits (`<= 8,000` chars) and output limits (`max_tokens <= 512`).
- *Tradeoff*: Actual dollar exposure per key varies within bounded limits depending on prompt/output token length, and admitted failures consume one unit without refunds. Chosen because output token counts are unknown before inference completes, provider tokenization differs, and a strict currency cap requires worst-case pre-reservation, settlement, and crash-reconciliation machinery beyond a weekend build.

### 4. Why Enforce Budgets at the Gateway (First-Principles)
Clients cannot be trusted to enforce their own budgets because any caller holding the real upstream provider API key can bypass client-side counters, share or leak the credential, or exhaust team spend. Centralizing enforcement at the gateway establishes a strict security boundary: upstream provider keys never leave server memory, callers receive revocable virtual keys, and every request passes through server-side authentication and atomic database admission before any upstream network call occurs.

### 5. Why Atomic Conditional PostgreSQL Updates Prevent Race Conditions (and How Row Locks Work)
If code performs `SELECT requests_admitted` -> check in JS -> `UPDATE`, two simultaneous requests on a key with `1` unit left will both read `remaining = 1` before either writes, admitting both and calling the LLM twice. Instead, `GatewayRepository.admitRequest()` runs inside a single transaction:

```sql
UPDATE virtual_keys
SET requests_admitted = requests_admitted + 1
WHERE id = $1 AND active = TRUE AND requests_admitted < request_limit
RETURNING id, requests_admitted, request_limit;
```

Under PostgreSQL's default `READ COMMITTED` isolation, the first concurrent transaction acquires a row-level write lock on that `virtual_keys` row; the second transaction blocks on that row lock until the first commits or rolls back. Once the first commits `requests_admitted = request_limit`, PostgreSQL re-evaluates the `WHERE` predicate (`requests_admitted < request_limit`) against the newly committed row, matches `0` rows (`[[], 0]`), and rolls back before inserting any `gateway_requests` row or contacting any provider. This works safely across multiple server processes and container replicas without JavaScript mutexes or Redis.

### 6. Why Network Calls Occur Outside Database Transactions
LLM inference takes hundreds of milliseconds to several seconds. Holding a PostgreSQL transaction open across an upstream `fetch` would hold the `virtual_keys` row lock and a connection-pool slot for the entire inference latency, blocking concurrent requests on the same key and exhausting the conservative connection pool (`DATABASE_POOL_MAX=5` by default). Instead, admission commits in a sub-millisecond local transaction, inference runs completely outside any transaction, and finalization commits in a second short transaction.

### 7. Why Virtual API Keys Are Hashed & Provider Credentials Stay Server-Side
Virtual keys are generated with `crypto.randomBytes(32)` (256 bits of entropy), prefixed with `llmg_`, and hashed with SHA-256 before storage (`key_hash char(64)`). Only the hex digest and short `key_prefix` live in PostgreSQL; the raw key is printed once at creation and cannot be recovered if lost. A fast cryptographic hash is safe here (unlike human passwords) because keys are high-entropy machine secrets immune to dictionary/brute-force attacks. Provider credentials (`PRIMARY_API_KEY`, `FALLBACK_API_KEY`) live only in server environment secrets and are injected solely into outbound provider `Authorization` headers (`redirect: 'error'`), never logged or forwarded to clients.

### 8. Why Fallback Is Bounded (and Timeouts Never Retry the Same Provider)
An upstream timeout does not prove the upstream model did no work—the provider may have generated tokens and billed the account before the gateway aborted the socket. Automatically retrying the same upstream `POST` risks silent duplicate charges. Our policy therefore allows **at most one** fallback to a separate configured provider only on retryable failures (`timeout`, `transport`, `429`, `5xx`, or malformed `2xx`) when `FALLBACK_ENABLED=true`, attempt 1 failure was persisted, and monotonic deadline headroom remains (`REQUEST_DEADLINE_MS` > `PROVIDER_TIMEOUT_MS`). In the current production deployment (`FALLBACK_ENABLED=false`), fallback is disabled so Groq errors fail explicitly and predictably; enabling an optional NVIDIA NIM fallback requires setting `FALLBACK_ENABLED=true` and `FALLBACK_*` secrets. Upstream `400`/`401`/`403`/`404`/`422` errors always fail fast with sanitized `502 UPSTREAM_FAILURE`.

### 9. Why Unknown Cost Is `null` (Not `0`) & Why Usage Is Persisted Before Responding
If an upstream response omits `usage` or uses a model without verified pricing, storing `0` would silently underreport spend and falsely signal complete billing. Keeping `estimated_cost_usd` as `null`, incrementing `unknown_cost_attempts` / `unknown_usage_attempts`, and setting `accounting_complete: false` makes billing gaps explicit—including when a failed provider attempt occurs (verified during initial production testing before updating the Groq credential). Cost estimates use a simplified standard per-token schedule (`$0.17`/1M input, `$0.36`/1M output for Groq `openai/gpt-oss-20b`) without cached-input discounts (`$0.09`/1M) or separate reasoning-token reconciliation, so estimates are not guaranteed to match the provider invoice. Similarly, usage and request status are committed synchronously **before** returning `200` to the caller (post-provider DB failure returns `503`) so the gateway never delivers an unrecorded completion or retries a provider call to recover from a DB logging failure.

### 10. Scope Deliberately Cut
- **Product frontend**: Cut (not scored; `GET /docs` serves developer API docs only).
- **Streaming SSE**: Cut to preserve atomic validation, 1 MiB response bounds, and exact post-completion accounting.
- **Redis / queues / microservices**: Cut to avoid operational complexity when PostgreSQL handles atomic quotas cleanly.
- **Token/currency pre-reservation, idempotency keys, semantic caching**: Cut to keep the core reliable within assignment scope.

### 11. Most Uncertain Engineering Decision (Both Sides)
**Counting failed post-admission requests against the caller's lifetime budget (no refunds).**
- *For*: Guarantees an ironclad upper bound on upstream invocations (`<= 2 * request_limit` attempts even during outages), eliminates concurrent refund race conditions, and keeps `requests_admitted` strictly equal to `gateway_requests` rows.
- *Against*: If a caller experiences upstream `503`/`504` outages or a DB failure after admission, they lose allowance despite receiving no model output. With more time, provably non-billable pre-flight failures (e.g., `startAttempt` failing before `fetch`) could be refunded safely while keeping ambiguous timeouts non-refundable.

### 12. Failure Scenarios, Known Limitations, & One-Week Roadmap
- **Where it breaks**: Render free-tier instances spin down when idle and Neon serverless compute takes time to resume (causing cold-start latency on the first idle request, mitigated with `DATABASE_CONNECT_TIMEOUT_MS=30000`); mid-flight process crashes leave `pending`/`started` rows with no automatic cleanup; DB outages fail closed (`503`); client retries consume new units; reasoning models such as `openai/gpt-oss-20b` consume `max_tokens` for internal reasoning, so if `finish_reason="length"` occurs with empty `content`, the gateway returns a sanitized `502` (`UPSTREAM_EMPTY_COMPLETION_LENGTH`) while preserving any provider-reported token usage and estimated cost (`reasoning_effort: "low"` is sent specifically for `groq:openai/gpt-oss-20b` to reduce token exhaustion under `max_tokens <= 512`).
- **Local Demo Mode vs Production**: `DemoProviderAdapter` (`PRIMARY_PROVIDER=demo`) enables credential-free local evaluation with real PostgreSQL auth/budgets and clearly labeled simulated `$0.00` responses, and is explicitly rejected by both `env.ts` and `registry.ts` whenever `NODE_ENV=production`.
- **Dependency Security**: Patched `zod` (`^4.6.7`, `GHSA-mrhx-c7xc-m3w5`), `vitest` (`^5.1.2`, `@vitest/mocker` & `tinypool`), and `glob` (`^14.0.9` override for TypeORM `0.3.31`'s transitive `glob`/`minimatch` without a risky TypeORM v1 major upgrade), achieving `0` vulnerabilities on both `npm audit --omit=dev` and `npm audit`.
- **One more week (priority order)**:
  1. **Idempotency keys & stale-attempt reconciler**: Deduplicate client retries and inspect/resolve stuck `pending`/`started` rows.
  2. **Worst-case USD pre-reservation & settlement**: Reserve maximum possible input+output+fallback cost atomically before inference and settle actual reported cost afterward.
  3. **Per-minute RPM/TPM rate limiting & circuit breakers**: Protect upstream provider quotas and export Prometheus latency/fallback metrics.
