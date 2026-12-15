# Deployment Guide

This guide covers deploying the RentOk Minimal LLM Gateway to an HTTPS-capable container host with managed PostgreSQL. No cloud resources are provisioned automatically by this repository; follow the option matching your account.

## Hosting Comparison (Verified 2026-12-15)

| Platform | Compute Tier | PostgreSQL Option | Caveats / Limitations |
| --- | --- | --- | --- |
| **Render + Neon** *(recommended for quick assignment demo)* | Render Web Service (Docker) | Neon Free PostgreSQL (or Render Managed Postgres from \$6/mo) | Render free web services spin down after inactivity (cold-start latency); Render free Postgres expires after 30 days, whereas Neon free tier provides persistent TLS PostgreSQL (`?sslmode=require`). |
| **Railway** | Railway Service (Dockerfile) | Railway Postgres service | Free plan grants \$1/mo credit and sleeps services/DBs after 5–10 min of inactivity; Hobby plan starts at \$5/mo with \$5 usage credits. |
| **Azure Container Apps + Azure Database for PostgreSQL** *(aligned with RentOk's Azure stack)* | ACA Consumption plan (free monthly grant: 180,000 vCPU-s, 360,000 GiB-s, 2M requests) | Azure Database for PostgreSQL Flexible Server | Managed Azure PostgreSQL incurs pay-as-you-go charges outside Azure Free Account / free-offer eligibility. |

## Pre-Deployment Checklist

1. Ensure the production `DATABASE_URL` does **not** end in `_test` and does **not** match `TEST_DATABASE_URL` (the startup validator in `src/config/env.ts` blocks test databases when `NODE_ENV=production`).
2. Ensure `PRIMARY_BASE_URL` (and `FALLBACK_BASE_URL` when `FALLBACK_ENABLED=true`) uses `https://`.
3. Configure secrets in the host secret store—never bake `.env` or keys into Docker images or Git.
4. Set `DATABASE_SSL=true` (or include `?sslmode=require` / `verify-full` in `DATABASE_URL`) so TLS certificate verification is enforced.

## Controlled Deployment & Migration Steps

Always run migrations **once** as a release step before routing live traffic to a new container revision:

```bash
# 1. Build the production image locally or in CI
docker build -t rentok-llm-gateway:v1.0.0 .

# 2. Run committed database migrations once against the production DB
docker run --rm \
  -e NODE_ENV=production \
  -e DATABASE_URL="<PRODUCTION_DATABASE_URL>" \
  -e DATABASE_SSL=true \
  -e DATABASE_CONNECT_TIMEOUT_MS=30000 \
  -e DATABASE_STATEMENT_TIMEOUT_MS=15000 \
  rentok-llm-gateway:v1.0.0 \
  npm run migration:run:prod

# Or directly from your local repo shell without overriding .env:
# NODE_ENV=production DATABASE_URL="<PRODUCTION_DATABASE_URL>" DATABASE_SSL=true npm run migration:run:prod

# 3. Issue a low-limit dedicated reviewer virtual key (share privately, never commit)
docker run --rm \
  -e NODE_ENV=production \
  -e DATABASE_URL="<PRODUCTION_DATABASE_URL>" \
  -e DATABASE_SSL=true \
  rentok-llm-gateway:v1.0.0 \
  npm run keys:create:prod -- --name reviewer --limit 20
```

## Required Production Environment Variables

```env
NODE_ENV=production
PORT=3000
DOCS_ENABLED=true
DATABASE_URL=postgresql://<user>:<password>@<managed-postgres-host>:5432/<db>?sslmode=verify-full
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

*(If NVIDIA fallback credentials are available, also set `FALLBACK_ENABLED=true`, `FALLBACK_PROVIDER=nvidia`, `FALLBACK_BASE_URL=https://integrate.api.nvidia.com/v1`, `FALLBACK_API_KEY=<nvidia-secret>`, and `FALLBACK_MODEL=<verified-nvidia-model>`.)*

## Option A: Deploy on Render (Docker + Managed Postgres / Neon)

1. Push the repository to a private or shared GitHub repo (after verifying `git status` and secrets).
2. Create a PostgreSQL database on Neon (or Render Postgres) and copy its TLS connection string.
3. In Render Dashboard: **New + -> Web Service -> Connect repository -> Runtime: Docker**.
4. Set **Health Check Path** to `/ready` (or `/health`).
5. Add all production environment variables in Render's **Environment** tab.
6. Run `npm run migration:run:prod` and `npm run keys:create:prod -- --name reviewer --limit 20` via Render Shell (or a one-off local `docker run --rm` against the managed DB).

## Option B: Deploy on Azure Container Apps (Aligned with RentOk Stack)

```bash
# Prerequisites: az login, resource group, Azure Container Registry (or GHCR), managed PostgreSQL
RG="rentok-gateway-rg"
LOC="centralindia"
ACR="rentokgatewayacr"
ENV_NAME="rentok-gateway-env"
APP_NAME="rentok-llm-gateway"

az group create --name "$RG" --location "$LOC"
az acr create --resource-group "$RG" --name "$ACR" --sku Basic --admin-enabled true
az acr build --registry "$ACR" --image llm-gateway:v1.0.0 .

# Run migrations once from a secure operator shell before exposing traffic
docker run --rm \
  -e NODE_ENV=production \
  -e DATABASE_URL="<AZURE_POSTGRES_TLS_URL>" \
  -e DATABASE_SSL=true \
  "$ACR.azurecr.io/llm-gateway:v1.0.0" \
  npm run migration:run:prod

az containerapp env create --name "$ENV_NAME" --resource-group "$RG" --location "$LOC"
az containerapp create \
  --name "$APP_NAME" \
  --resource-group "$RG" \
  --environment "$ENV_NAME" \
  --image "$ACR.azurecr.io/llm-gateway:v1.0.0" \
  --target-port 3000 \
  --ingress external \
  --min-replicas 1 \
  --max-replicas 2 \
  --secrets db-url="<AZURE_POSTGRES_TLS_URL>" groq-key="<GROQ_API_KEY>" \
  --env-vars NODE_ENV=production PORT=3000 DOCS_ENABLED=true DATABASE_SSL=true \
    DATABASE_URL=secretref:db-url PRIMARY_PROVIDER=groq \
    PRIMARY_BASE_URL=https://api.groq.com/openai/v1 \
    PRIMARY_API_KEY=secretref:groq-key PRIMARY_MODEL=openai/gpt-oss-20b
```

## Safe Rollback Procedure

1. **Application Rollback**: Re-point the container host (Render deploy rollback / `az containerapp revision activate` / Railway rollback) to the previous known-good image tag. Do **not** drop tables or run destructive `down` migrations during an emergency rollback unless the migration added incompatible constraints—additive migrations should remain backward-compatible with the prior release.
2. **Credential Compromise Rollback**:
   - Virtual key leaked: immediately run `npm run keys:revoke:prod -- --id <key-uuid>` and issue a new key.
   - Upstream provider key leaked: rotate the provider key in the provider dashboard and update `PRIMARY_API_KEY` / `FALLBACK_API_KEY` in host secrets, triggering a zero-downtime revision restart.

## Post-Deploy Verification

Once deployed, run the reviewer smoke commands from `README.md` against the public HTTPS URL (`https://<deployed-host>`), verifying `GET /health`, `GET /ready`, `GET /openapi.json`, `GET /docs/`, a real `POST /v1/chat/completions`, `GET /v1/usage`, and `429` exhaustion with a separate 1-request test key.
