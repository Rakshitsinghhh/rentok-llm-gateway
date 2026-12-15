# Deployment Guide

This guide documents the deployed Render + Neon production architecture, hosting tradeoffs, controlled database migration procedure, and rollback steps.

## Deployed Production Architecture

- **Web Host**: Render Docker Web Service (`https://rentok-llm-gateway-0vgp.onrender.com`)
- **Database**: Neon PostgreSQL `18.7` (`sslmode=verify-full`, `DATABASE_SSL=true`)
- **Upstream Provider**: Groq (`https://api.groq.com/openai/v1`), model `openai/gpt-oss-20b`
- **Fallback**: `FALLBACK_ENABLED=false` (optional NVIDIA NIM fallback supported via `FALLBACK_*` env vars)
- **API Docs**: `https://rentok-llm-gateway-0vgp.onrender.com/docs/` and `/openapi.json` (`DOCS_ENABLED=true`)

## Hosting Comparison (Verified 2026-12-15)

| Platform | Compute Tier | PostgreSQL Option | Caveats / Limitations |
| --- | --- | --- | --- |
| **Render + Neon** *(deployed)* | Render Web Service (Docker) | Neon PostgreSQL 18.7 (TLS `verify-full`) | Render free web services spin down after inactivity (cold-start latency); Neon serverless compute can take several seconds to wake from suspend (hence `DATABASE_CONNECT_TIMEOUT_MS=30000`). Render free Postgres expires after 30 days, whereas Neon provides persistent TLS Postgres. |
| **Railway** | Railway Service (Dockerfile) | Railway Postgres service | Free plan grants \$1/mo credit and sleeps services/DBs after 5–10 min of inactivity; Hobby plan starts at \$5/mo with \$5 usage credits. |
| **Azure Container Apps + Azure Database for PostgreSQL** *(aligned with RentOk's Azure stack)* | ACA Consumption plan (free monthly grant: 180,000 vCPU-s, 360,000 GiB-s, 2M requests) | Azure Database for PostgreSQL Flexible Server | Managed Azure PostgreSQL incurs pay-as-you-go charges outside Azure Free Account / free-offer eligibility. |

## Verified Production Configuration

The production service uses the following validated configuration (secrets stored in Render environment settings, never in Git or Docker images):

```env
NODE_ENV=production
PORT=3000
DOCS_ENABLED=true
DATABASE_URL=postgresql://<user>:<password>@<neon-host>/<db>?sslmode=verify-full
DATABASE_SSL=true
DATABASE_POOL_MAX=5
DATABASE_CONNECT_TIMEOUT_MS=30000
DATABASE_STATEMENT_TIMEOUT_MS=15000
PRIMARY_PROVIDER=groq
PRIMARY_BASE_URL=https://api.groq.com/openai/v1
PRIMARY_API_KEY=<provider-secret>
PRIMARY_MODEL=openai/gpt-oss-20b
FALLBACK_ENABLED=false
PROVIDER_TIMEOUT_MS=15000
REQUEST_DEADLINE_MS=35000
LOG_LEVEL=info
```

Why these database defaults matter for Neon / serverless PostgreSQL:
- `DATABASE_CONNECT_TIMEOUT_MS=30000`: avoids premature timeout failures while Neon compute wakes from idle suspend over TLS.
- `DATABASE_POOL_MAX=5`: keeps connection usage conservative on small single-instance deployments.
- `DATABASE_STATEMENT_TIMEOUT_MS=15000`: bounds runaway queries without cutting off DDL migrations on cold serverless databases.
- `sslmode=verify-full` + `DATABASE_SSL=true`: enforces strict TLS certificate verification.

*(To enable NVIDIA fallback in production, set `FALLBACK_ENABLED=true`, `FALLBACK_PROVIDER=nvidia`, `FALLBACK_BASE_URL=https://integrate.api.nvidia.com/v1`, `FALLBACK_API_KEY=<nvidia-secret>`, and `FALLBACK_MODEL=<verified-nvidia-model>`.)*

## Controlled Migration & Key Issuance Procedure

Always run migrations **once** as an explicit pre-deploy / operator step before routing traffic to a new container revision (the app enforces `synchronize: false` and `migrationsRun: false` and verifies migrations on boot):

```bash
# 1. Build the production Docker image
docker build -t rentok-llm-gateway:v1.0.0 .

# 2. Run committed database migrations once against Neon production DB
NODE_ENV=production \
DATABASE_URL="postgresql://<user>:<password>@<neon-host>/<db>?sslmode=verify-full" \
DATABASE_SSL=true \
npm run migration:run:prod

# Or using the Docker image directly:
docker run --rm \
  -e NODE_ENV=production \
  -e DATABASE_URL="postgresql://<user>:<password>@<neon-host>/<db>?sslmode=verify-full" \
  -e DATABASE_SSL=true \
  rentok-llm-gateway:v1.0.0 \
  npm run migration:run:prod

# 3. Issue a dedicated reviewer virtual key (printed once; share privately)
NODE_ENV=production \
DATABASE_URL="postgresql://<user>:<password>@<neon-host>/<db>?sslmode=verify-full" \
DATABASE_SSL=true \
npm run keys:create:prod -- --name reviewer --limit 20
```

## Render Deployment Notes

1. Render builds directly from `Dockerfile` (multi-stage Node 24 Alpine build, non-root `gateway` user, production-only dependencies).
2. Set **Health Check Path** in Render to `/ready` (verifies bounded PostgreSQL readiness without calling the LLM).
3. `NODE_ENV=production` causes `src/config/env.ts` to ignore `.env` and reject any `DATABASE_URL` ending in `_test` or matching `TEST_DATABASE_URL`.

## Safe Rollback Procedure

1. **Application Rollback**: In Render Dashboard (**Events / Deploys**), roll back to the previous healthy deploy/image. Because migrations are additive (`InitialSchema1734200000000`), do not run destructive `down` migrations during emergency rollbacks.
2. **Credential Compromise Rollback**:
   - Virtual key exposed: run `npm run keys:revoke:prod -- --id <key-uuid>` and issue a replacement key.
   - Upstream provider key exposed: rotate the key in Groq/NVIDIA console, update `PRIMARY_API_KEY` / `FALLBACK_API_KEY` in Render environment settings, and redeploy.
