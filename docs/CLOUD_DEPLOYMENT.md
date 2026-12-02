# HealOps — Zero-Cost Cloud Deployment Guide (Vercel + Neon)

This guide covers deploying HealOps publicly at **₹0 with no credit card required** using **two independent Vercel Hobby projects** (Frontend + Express.js Backend) connected to **Neon Free PostgreSQL (Singapore)**. Existing Render Free instructions are retained in Section 8 for future use, and local Docker Compose / Kubernetes manifests remain completely unchanged.

---

## 1. Architecture Overview (Vercel + Vercel + Neon)

| Tier | Platform | Role |
| :--- | :--- | :--- |
| **Frontend** | Vercel Hobby Project 1 (`healops-frontend`) | Serves React/Vite static SPA (`dist/`) over global Edge CDN; `vercel.json` handles React Router fallback. |
| **Backend API** | Vercel Hobby Project 2 (`healops-backend`) | Runs Express.js via Vercel's zero-config Express entry point (`backend/index.js`) in Singapore (`sin1` via `backend/vercel.json`). |
| **Database** | Neon Free PostgreSQL (Singapore `ap-southeast-1`) | Managed PostgreSQL with TLS (`?sslmode=require`) and pooled endpoint (`-pooler`). Starts completely empty. |

> **Important Scope Note:** Live Prometheus telemetry scraping, Alertmanager internal routing, and Kubernetes `restart_deployment` remediation require an in-cluster Kubernetes deployment (`k8s/`). In standalone Vercel cloud mode, these cluster-only subsystems honestly report as **Unavailable**, while core incident management, webhook ingestion, rule-based/AI RCA, and task management remain fully operational.

---

## 2. Database Setup & Safe Initialization — Neon Free (Singapore)

1. Provision your Neon project in **AWS Asia Pacific (Singapore) (`aws-ap-southeast-1`)**.
2. Copy **both** connection strings from the Neon dashboard:
   - **Pooled connection string** (`-pooler` hostname with `?sslmode=require`) → use as `DATABASE_URL` in Vercel Backend runtime.
   - **Direct connection string** (without `-pooler`, with `?sslmode=require`) → recommended for one-time manual schema initialization.
3. **SSL & Serverless Pooling:**
   - The backend `pg` Pool (`pg@^8.23.0`) preserves `?sslmode=require` with TLS certificate verification enabled (`rejectUnauthorized: false` is never used).
   - Under Vercel (`VERCEL=1`), `backend/src/db/index.js` configures serverless-safe pool limits (`max: 3` per instance, `idleTimeoutMillis: 5000`, `connectionTimeoutMillis: 10000`) and a pool idle-error listener so Neon's 5-minute compute suspension never crashes the function.
4. **Initializing the Neon Schema Securely (Before Traffic):**
   - Neon starts as a fresh database—no local development or demonstration incidents are copied automatically.
   - Run the idempotent initializer once from your local `backend/` directory (never commit the URL):
     ```bash
     cd backend
     # PowerShell:
     $env:DATABASE_URL="<YOUR_NEON_DIRECT_OR_POOLED_URL_WITH_SSLMODE_REQUIRE>"
     npm run db:init
     Remove-Item Env:DATABASE_URL
     ```
     ```bash
     # macOS / Linux / Git Bash:
     DATABASE_URL="<YOUR_NEON_DIRECT_OR_POOLED_URL_WITH_SSLMODE_REQUIRE>" npm run db:init
     ```
   - **Cold-Start Fallback:** Even if a request reaches Vercel before manual `db:init`, `backend/src/app.js` calls `ensureInitialized()` once per warm instance (`information_schema.tables` check verifying all 6 required tables + transaction-locked `createTables()` if any table is missing). Warm requests incur zero DDL overhead.

---

## 3. Generating Secure Secrets Locally

Generate distinct cryptographically random secrets locally before configuring Vercel (never commit real values to Git):

```bash
# 1. JWT_SECRET (32-byte hex = 64 chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 2. ALERTMANAGER_WEBHOOK_TOKEN (32-byte hex = 64 chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 3. REGISTRATION_INVITE_CODE (24-byte base64url = 32 chars)
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

---

## 4. Backend Deployment — Vercel Hobby Project 2 (`healops-backend`)

Deploy the Express backend **first** so you have its `https://<backend>.vercel.app` URL for the frontend build.

1. In Vercel Dashboard, click **Add New → Project** and import your GitHub repository.
2. Configure Project Settings:

| Setting | Exact Value |
| :--- | :--- |
| **Project Name** | `healops-backend` (or preferred name) |
| **Framework Preset** | `Express` *(zero-config Express detection; or `Other`)* |
| **Root Directory** | `backend` |
| **Build Command** | Leave empty / default (`npm install` runs automatically; zero-config Express detects `backend/index.js`) |
| **Output Directory** | Leave empty / default |
| **Install Command** | `npm ci` *(optional; default `npm install` also works)* |
| **Node.js Version** | **24.x** or **26.x** (Project Settings → Build and Deployment → Node.js Version; Vercel supports 22.x / 24.x Maintenance LTS and 26.x Active LTS default; Node 20 is EOL on Vercel) |
| **Function Region** | `sin1` (Singapore — configured automatically by `backend/vercel.json`) |
| **Plan** | **Hobby (₹0, no credit card)** |

> **Why `backend/vercel.json` Sets `regions: ["sin1"]`:** Vercel Hobby defaults Functions to `iad1` (US East), while allowing **one** custom single region per project. Setting `["sin1"]` co-locates the Express API with Neon Singapore.

### Backend Environment Variables (Vercel Project 2)

| Variable | Required | Placeholder / Example | Notes |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | **Yes** | `production` | Enables production security enforcement |
| `DEPLOYMENT_ENV` | **Yes** | `cloud` | Explicitly identifies standalone cloud mode (also auto-detected via `VERCEL=1`) |
| `DATABASE_URL` | **Yes** | `postgres://<USER>:<PASSWORD>@<NEON_POOLER_HOST>/<DB>?sslmode=require` | Prefer Neon `-pooler` URL |
| `JWT_SECRET` | **Yes** | `<YOUR_STRONG_RANDOM_JWT_SECRET>` | Min 16 chars; startup fails if missing or placeholder |
| `REGISTRATION_INVITE_CODE` | **Yes** | `<YOUR_STRONG_REGISTRATION_INVITE_CODE>` | Min 12 chars; gates `POST /api/auth/register` |
| `CORS_ORIGIN` | **Yes** | `https://<YOUR_FRONTEND_PROJECT>.vercel.app` | Comma-separated allowed Vercel frontend origin(s) — update & redeploy once Project 1 URL is known |
| `ALERTMANAGER_WEBHOOK_TOKEN` | **Yes** | `<YOUR_RANDOM_WEBHOOK_TOKEN>` | Protects `POST /api/incidents/webhook` |
| `DB_POOL_MAX` | Optional | `3` | Default `3` in serverless mode |
| `DATABASE_SSL` | Optional | `true` | Only needed if URL omits `sslmode` |
| `GEMINI_API_KEY` | Optional | *(leave unset for ₹0)* | Rule-based heuristic RCA (`rule-based-engine`) works without paid AI keys |
| `OPENAI_API_KEY` | Optional | *(leave unset for ₹0)* | Rule-based heuristic RCA works without paid AI keys |

---

## 5. Frontend Deployment — Vercel Hobby Project 1 (`healops-frontend`)

1. In Vercel Dashboard, click **Add New → Project** and import the **same** GitHub repository again.
2. Configure Project Settings:

| Setting | Exact Value |
| :--- | :--- |
| **Project Name** | `healops-frontend` (or preferred name) |
| **Framework Preset** | `Vite` |
| **Root Directory** | `.` (repository root) |
| **Build Command** | `npm run build` |
| **Output Directory** | `dist` |
| **Routing** | Root `vercel.json` rewrites `/(.*) -> /index.html` |
| **Plan** | **Hobby (₹0, no credit card)** |

### Frontend Environment Variables (Vercel Project 1)

| Variable | Required | Placeholder / Example | Notes |
| :--- | :---: | :--- | :--- |
| `VITE_API_BASE_URL` | **Yes** | `https://<YOUR_BACKEND_PROJECT>.vercel.app` | Public URL of Vercel Backend Project 2 |

> **Security Note:** Never put `JWT_SECRET`, `DATABASE_URL`, `REGISTRATION_INVITE_CODE`, `ALERTMANAGER_WEBHOOK_TOKEN`, or AI keys in any `VITE_*` variable—Vite embeds `VITE_*` values into public client JavaScript.

3. After Project 1 deploys, copy its `https://<YOUR_FRONTEND_PROJECT>.vercel.app` URL into Project 2's `CORS_ORIGIN` env var and trigger a **Redeploy** on Project 2.

---

## 6. Public Registration Security, Operator Accounts & Workspace Limitations

1. **Invite-Code Protection:**
   - `POST /api/auth/register` enforces `REGISTRATION_INVITE_CODE` via constant-time SHA-256 comparison (`crypto.timingSafeEqual`).
   - `GET /api/auth/config` exposes only `{ invite_required: true|false }`—never the secret value.
   - `POST /api/auth/login` does not require an invite code.
2. **First Operator & Teacher/Evaluator Account Creation:**
   - Open `https://<YOUR_FRONTEND_PROJECT>.vercel.app/login`, switch to **Create Workspace**, and register with your `REGISTRATION_INVITE_CODE`.
   - For a professor or evaluator: either share the Vercel URL and `REGISTRATION_INVITE_CODE` privately so they can create their own workspace, or pre-create an evaluator account and share credentials privately out-of-band (never commit credentials to Git).
3. **Shared Operator Workspace Limitation:**
   - Tasks (`/api/tasks`) are scoped per `user_id`, whereas **incidents, RCA reports, and remediation records are shared across all authenticated operators** in the single HealOps workspace. Only share `REGISTRATION_INVITE_CODE` with trusted reviewers/operators.
4. **Rule-Based RCA Without Paid AI APIs:**
   - Leaving `GEMINI_API_KEY` and `OPENAI_API_KEY` unset runs `rule-based-engine` (`healops-heuristic-v1`) at ₹0 and honestly reports `low (40%)` confidence when Prometheus is unavailable.

---

## 7. Vercel Hobby & Neon Free Limitations

- **Vercel Hobby Function Limits:** 2 GB memory / 1 vCPU; up to 300s execution duration (Fluid Compute); **single region only** (`sin1` configured in `backend/vercel.json`); 100 GB bandwidth/month; no persistent disk; cold starts (~1–3s) on idle instances.
- **Neon Free Limitations:** Compute suspends after 5 minutes of inactivity (1–2s cold wake-up on first SQL query); 0.5 GB storage; always use the `-pooler` endpoint in serverless runtime.
- **In-Cluster Features Disabled:** Live Prometheus metrics, internal Alertmanager webhook push, and Kubernetes `restart_deployment` remediation are intentionally disabled without Kubernetes API access; local Kubernetes (`k8s/`) and Docker Compose (`docker-compose.yml`) remain unchanged for full cluster demos.

---

## 8. Alternative Future Option: Render Free Web Service

If deploying the backend to Render in the future (note: Render may request payment-method verification on some accounts):

| Setting | Value |
| :--- | :--- |
| **Service Type / Plan** | Web Service / Free (`Singapore`) |
| **Root Directory** | `backend` |
| **Build / Start Command** | `npm ci` / `npm start` |
| **Health Check Path** | `/health` |
| **Runtime Env Var** | `NODE_VERSION=24`, `DEPLOYMENT_ENV=cloud`, `NODE_ENV=production` |
| **Required Secrets** | `DATABASE_URL`, `JWT_SECRET`, `REGISTRATION_INVITE_CODE`, `CORS_ORIGIN`, `ALERTMANAGER_WEBHOOK_TOKEN` |

- **Future K3s Migration:** Deploying `k8s/` manifests onto a single-node **K3s** VPS restores full in-cluster Prometheus telemetry, Alertmanager rules, Grafana dashboards, and RBAC self-healing with zero code changes.
