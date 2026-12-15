# Local Setup Guide

Reproducible instructions for running and testing the RentOk Minimal LLM Gateway locally on **Linux**, **macOS**, or **Windows (WSL2 + Docker Desktop)**.

> **Single-command credential-free demo**: Run `./scripts/demo.sh` to automatically install dependencies, configure local `PRIMARY_PROVIDER=demo` (no Groq/NVIDIA key needed), start Docker PostgreSQL, migrate, create one reusable local demo key, and launch the gateway at `http://localhost:3000/docs/`.
>
> **Setup assistant modes**: Run `./scripts/setup.sh` (interactive), `./scripts/setup.sh --demo`, or `./scripts/setup.sh --live` (prompts securely for a Groq API key). `./scripts/setup.sh` never overwrites an existing `.env`, never deletes containers/volumes, and refuses remote or `*_test` database URLs.

---

## Prerequisites & Supported Versions

| Tool | Required / Verified Version | Notes |
| --- | --- | --- |
| **Node.js** | `24` LTS (`.nvmrc`; `engines.node >= 22.0.0`) | `nvm use` reads `.nvmrc` |
| **npm** | Bundled with Node.js (verified `12.1.0`) | Uses `package-lock.json` via `npm ci` |
| **Docker & Docker Compose** | Docker Engine + Compose v2 (`docker compose`) | Windows users: enable **WSL 2 integration** in Docker Desktop |
| **Git** | Any recent version | Required to clone the repository |
| **LLM Provider Key** | Groq API key (`https://api.groq.com/openai/v1`) | Only needed for live `POST /v1/chat/completions` calls; unit & integration tests use deterministic stubs |

---

## Setup A: Local Node.js + PostgreSQL in Docker (Recommended for Development)

### 1. Clone the repository
```bash
git clone https://github.com/Rakshitsinghhh/rentok-llm-gateway.git
cd rentok-llm-gateway
```

### 2. Install locked dependencies
```bash
npm ci
```

### 3. Create `.env` without overwriting an existing file
```bash
cp -n .env.example .env
```

### 4. Configure the local PostgreSQL connection
Edit `.env` and set `DATABASE_URL` to match `compose.yaml` (and `DATABASE_SSL=false` for local non-TLS Docker Postgres):
```env
DATABASE_URL=postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway
DATABASE_SSL=false
```

### 5. Start the PostgreSQL Docker Compose service
```bash
docker compose up -d postgres
```
*(Wait—if you already have a PostgreSQL container bound to host port `5432`, do **not** start a second one on `5432`. Point `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` to two separate databases inside your existing local PostgreSQL instance instead.)*

### 6. Wait until PostgreSQL is ready
```bash
docker compose exec -T postgres pg_isready -U postgres -d llm_gateway
```

### 7. Create a separate disposable integration-test database
Automated integration tests truncate tables between runs. Always keep `TEST_DATABASE_URL` separate from your development database:
```bash
docker compose exec -T postgres psql -U postgres -c "CREATE DATABASE llm_gateway_test;"
```
Add to `.env`:
```env
TEST_DATABASE_URL=postgresql://postgres:postgres_local_dev@localhost:5432/llm_gateway_test
```

### 8. Apply database migrations
```bash
npm run migration:run
```

### 9. Configure provider credentials in `.env`
Either use **credential-free local demo mode**:
```env
PRIMARY_PROVIDER=demo
PRIMARY_MODEL=demo-local-v1
```
*(Rejected automatically if `NODE_ENV=production`; returns clearly labeled `[DEMO MODE - SIMULATED RESPONSE]` replies with `$0.00` external cost.)*

Or configure **live Groq inference** with your own key from https://console.groq.com/keys (never commit `.env`):
```env
PRIMARY_PROVIDER=groq
PRIMARY_BASE_URL=https://api.groq.com/openai/v1
PRIMARY_API_KEY=<your-groq-api-key>
PRIMARY_MODEL=openai/gpt-oss-20b
```
*(You can also run `npm test` and `npm run test:integration` using deterministic stub providers without any external API key.)*

### 10. Create a local virtual API key
```bash
npm run keys:create -- --name local-dev --limit 5
```
Copy the printed `llmg_...` key immediately—only its SHA-256 hash is saved in PostgreSQL.

### 11. Start the development server
```bash
npm run dev
```

### 12. Open localhost Swagger documentation
Visit **http://localhost:3000/docs/** (or `http://localhost:3000/`, which redirects to `/docs/`).

### 13. Execute unit, integration, and security audit checks
```bash
npm run typecheck
npm run build
npm test
npm run test:integration
npm run test:all
npm audit --omit=dev
```
*(Note: `npm 12` may warn about blocked install scripts for `esbuild` and `@scarf/scarf`. `esbuild` uses prebuilt optional platform binaries cleanly without its postinstall script, and blocking `@scarf/scarf` prevents Swagger telemetry scripts while leaving Swagger UI assets unaffected.)*

---

## Setup B: Containerized Application Setup (`Dockerfile` / `compose.yaml`)

`Dockerfile` builds a multi-stage Node 24 Alpine production image running as non-root user `gateway` with `npm ci --omit=dev`.
- **Verified**: Building the image (`docker build -t rentok-llm-gateway:local .`) and running `npm run migration:run:prod`, `npm run keys:create:prod`, `/health`, `/ready`, `/openapi.json`, `/docs/`, and `SIGTERM` shutdown against an isolated `postgres:16-alpine` container.
- **Docker Compose `app` profile (`compose.yaml`)**: `compose.yaml` defines a `gateway` service under `profiles: ["app"]` that loads `.env` and waits for `postgres` health. Note that inside the Compose network, `DATABASE_URL` in `.env` must use the service hostname `postgres` (`@postgres:5432/llm_gateway`) rather than `localhost`, and `NODE_ENV=production` requires running migrations first:
  ```bash
  docker compose --profile app build gateway
  docker compose --profile app run --rm gateway npm run migration:run:prod
  docker compose --profile app up -d gateway
  ```
  *(Note: the `docker compose --profile app` full-stack command itself is documented from `compose.yaml` and was not executed directly on the host machine to avoid colliding with an existing local container on port `5432`.)*

---

## Troubleshooting

| Issue | Likely Cause & Fix |
| --- | --- |
| **Port `3000` already in use (`EADDRINUSE`)** | Another local server is using `3000`. Set `PORT=3001` in `.env` or stop the conflicting process. |
| **PostgreSQL connection failures (`ECONNREFUSED` / timeout)** | Ensure Docker Desktop / Postgres is running (`docker compose ps`) and `DATABASE_URL` port/password match. For cold serverless DBs (Neon), keep `DATABASE_CONNECT_TIMEOUT_MS=30000`. |
| **Missing `DATABASE_URL` on startup** | `.env` does not exist or `DATABASE_URL` is blank. In `NODE_ENV=production`, `.env` is intentionally ignored—export `DATABASE_URL` in the environment. |
| **Invalid or missing provider credentials** | `loadAppEnv()` fails at boot if `PRIMARY_API_KEY` is empty; an invalid upstream key returns sanitized `502 UPSTREAM_FAILURE` on `/v1/chat/completions`. |
| **Exhausted virtual key (`429 BUDGET_EXCEEDED`)** | Lifetime `requests_admitted` reached `request_limit`. `GET /v1/usage` still works; issue a new key via `npm run keys:create -- --name <label> --limit <n>`. |
| **Pending database migrations detected** | Server startup blocks if migrations have not run (`synchronize: false`). Run `npm run migration:run` (dev) or `npm run migration:run:prod` (prod). |
| **Managed PostgreSQL TLS errors** | Ensure `DATABASE_SSL=true` and `?sslmode=verify-full` (or `require`) in `DATABASE_URL`. Never bypass TLS verification (`rejectUnauthorized: false`). |

---

## Safe Shutdown (Preserving Data Volumes)

Stop containers **without** `-v` so your PostgreSQL volume (`pg_data`) and virtual keys stay intact:

```bash
docker compose stop
# or remove containers while keeping volumes:
docker compose down
```
*(Never run `docker compose down -v` unless you intentionally want to wipe your local database volume.)*
