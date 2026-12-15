# Quick Start — Test the Hosted Gateway (~2 Minutes)

Evaluate the live deployment immediately without installing Node.js, PostgreSQL, or obtaining a Groq/NVIDIA API key. You only need the **dedicated reviewer virtual API key** supplied privately with the submission.

- **Production Gateway**: https://rentok-llm-gateway-0vgp.onrender.com (root `/` redirects to `/docs/`)
- **Live Swagger UI**: https://rentok-llm-gateway-0vgp.onrender.com/docs/
- **Health / Readiness**: `/health` | `/ready`

> **Cold-start note**: This service runs on Render's free tier and Neon serverless PostgreSQL. If the instance has been idle, the first request may take several seconds to wake up.

---

## Option A: Test in Swagger UI (No CLI Needed)

1. Open **https://rentok-llm-gateway-0vgp.onrender.com/docs/** in your browser.
2. Click **Authorize** (top right) and paste your privately provided reviewer virtual API key (`llmg_...`), then click **Authorize** and **Close**.
3. Expand **`POST /v1/chat/completions`**, click **Try it out**, and paste this payload:
   ```json
   {
     "model": "gateway-chat",
     "messages": [
       {
         "role": "user",
         "content": "Explain database transactions in two sentences."
       }
     ],
     "max_tokens": 512,
     "temperature": 0.2,
     "stream": false
   }
   ```
4. Click **Execute** and inspect the HTTP `200` response, `X-Request-Id` header, `choices[0].message.content`, `usage` tokens, and `gateway` metadata (`provider: "groq"`, `upstream_model: "openai/gpt-oss-20b"`).
5. Expand **`GET /v1/usage`**, click **Try it out -> Execute** (reading usage consumes **zero** request allowance).
6. Inspect `admitted`, `remaining`, `known_input_tokens`, `known_output_tokens`, `known_estimated_cost_usd`, and `accounting_complete`.

---

## Option B: Equivalent `curl` Commands

Store your private reviewer key in an environment variable without echoing it into shell history:

```bash
export GATEWAY_URL="https://rentok-llm-gateway-0vgp.onrender.com"
read -rsp 'Virtual API key: ' GATEWAY_KEY; echo

# 1. Non-consuming health & readiness checks
curl -fsS "$GATEWAY_URL/health"
curl -fsS "$GATEWAY_URL/ready"

# 2. Send one chat completion (consumes 1 request unit)
curl -i -sS "$GATEWAY_URL/v1/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "gateway-chat",
    "messages": [
      {
        "role": "user",
        "content": "Explain database transactions in two sentences."
      }
    ],
    "max_tokens": 512,
    "temperature": 0.2,
    "stream": false
  }'

# 3. Check usage & estimated spend (consumes 0 request units)
curl -fsS "$GATEWAY_URL/v1/usage" \
  -H "Authorization: Bearer $GATEWAY_KEY"

unset GATEWAY_KEY
```

*(You can also run the automated script `./scripts/smoke-test.sh` for read-only checks, or `./scripts/smoke-test.sh --live` to execute a single completion and verify usage counters.)*

---

## What the HTTP Status Codes Mean

| Status | Meaning |
| --- | --- |
| `200` | Request succeeded (or usage/health returned cleanly). |
| `401` | Missing, malformed, unknown, or revoked virtual API key (`INVALID_API_KEY`). |
| `429` | Lifetime request budget for your virtual key is exhausted (`BUDGET_EXCEEDED`); no upstream LLM call was made. |
| `502` | Upstream provider error (non-retryable 4xx config error, malformed 2xx, or upstream 5xx) (`UPSTREAM_FAILURE`). |
| `503` | Database unavailable, or upstream rate-limit/503 unavailable (`SERVICE_UNAVAILABLE`). |
| `504` | Upstream timeout or overall request deadline exceeded (`UPSTREAM_TIMEOUT`). |

## Important Reviewer Notes

- **No provider key needed**: You do not need a Groq or NVIDIA API key—provider credentials stay server-side only.
- **Lifetime request budget**: Each virtual key has a fixed lifetime admitted-request cap. Reading `GET /v1/usage` does **not** consume allowance.
- **Production provider**: Currently configured with **Groq** (`openai/gpt-oss-20b`). Secondary provider fallback is implemented and verified in automated/controlled tests, and is currently **disabled** (`FALLBACK_ENABLED=false`) in production.
- **Want to run locally without any API keys?**: Run `./scripts/demo.sh` (see [SETUP.md](SETUP.md)) for a credential-free local demo backed by real PostgreSQL.
