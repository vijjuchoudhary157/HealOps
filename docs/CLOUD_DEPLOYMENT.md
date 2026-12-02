# HealOps — Free Cloud Deployment Guide (Vercel + Render + Neon)

This guide explains how to deploy HealOps publicly at zero cost (₹0) using **Vercel Free** (React/Vite frontend), **Render Free** (Node.js/Express backend), and **Neon Free** (managed PostgreSQL in Singapore), while keeping local Docker Compose and Kubernetes manifests intact.

---

## 1. Architecture Overview (Cloud vs. Local Kubernetes)

In standalone cloud mode:
- **Frontend (Vercel Free):** Serves static Vite SPA assets over Edge CDN (`vercel.json` handles React Router fallback) and forwards API/health/ready calls to Render using `VITE_API_BASE_URL`.
- **Backend (Render Free):** Runs Express API on Node.js 24 LTS (`0.0.0.0:$PORT`), enforces `JWT_SECRET`, `REGISTRATION_INVITE_CODE`, and `CORS_ORIGIN`, and connects to Neon over verified TLS.
- **Database (Neon Free — Singapore):** Starts as a clean, fresh PostgreSQL database storing users, tasks, incidents, timeline events, RCA records, and remediation audit logs. No local database data is migrated automatically.

> **Important Scope Note:** Live Prometheus telemetry scraping, Alertmanager internal routing, and Kubernetes `restart_deployment` remediation require an in-cluster Kubernetes deployment (`k8s/`). In standalone cloud mode, these cluster-only subsystems honestly report as **Unavailable**, while core incident management, webhook ingestion, rule-based/AI RCA, and task management remain fully operational.

---

## 2. Database Setup — Neon Free (Singapore)

1. Provision your Neon project in **AWS Asia Pacific (Singapore) (`aws-ap-southeast-1`)** to minimize latency with Render Singapore.
2. Copy the Neon PostgreSQL connection string (`?sslmode=require` included).
3. **SSL Compatibility & Security:**
   - The backend `pg` Pool (`pg@^8.23.0`) respects `?sslmode=require` with TLS certificate verification enabled (`rejectUnauthorized: false` is never used).
   - If your connection string omits `sslmode`, set `DATABASE_SSL=true`.
   - The backend attaches a pool idle-error listener logging error messages only (never credentials or connection strings) so Neon's 5-minute compute suspension does not crash Node.js.
4. **Fresh Database & Automatic Schema Initialization:**
   - Neon starts completely empty—no local development or demonstration incidents are copied automatically.
   - On backend startup (`src/server.js`), `createTables()` (`src/db/init.js`) idempotently creates all 6 tables (`users`, `tasks`, `incidents`, `incident_events`, `incident_analyses`, `incident_remediations`) and indexes (`CREATE TABLE IF NOT EXISTS`).
   - Optionally, you may also run `npm run db:init` inside `backend/` with `DATABASE_URL` exported before the first boot.

---

## 3. Generating Secure Secrets Locally

Generate distinct cryptographically random secrets on your local machine before configuring Render (never commit real values to Git):

```bash
# 1. JWT_SECRET (32-byte hex = 64 chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 2. ALERTMANAGER_WEBHOOK_TOKEN (32-byte hex = 64 chars)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 3. REGISTRATION_INVITE_CODE (24-byte base64url = 32 chars)
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

---

## 4. Backend Deployment — Render Free

Create a **New Web Service** in Render connected to your GitHub repository:

| Setting | Recommended Value |
| :--- | :--- |
| **Service Type** | Web Service |
| **Region** | **Singapore** (matches Neon Singapore) |
| **Branch** | `main` |
| **Root Directory** | `backend` |
| **Runtime** | Node (`NODE_VERSION=24`) |
| **Build Command** | `npm ci` |
| **Start Command** | `npm start` |
| **Health Check Path** | `/health` |
| **Instance Type** | **Free** (512 MB RAM, 0.1 CPU) |

> **Runtime Selection (`NODE_VERSION=24`):** Node.js 20 reached End-of-Life on April 30, 2026. Setting `NODE_VERSION=24` pins Render to the supported Node.js 24 LTS line (Maintenance LTS through April 30, 2028) and works cleanly with `bcrypt@^6.0.0` (N-API), `express@^5.2.1`, and `pg@^8.23.0`. Local Docker (`node:20-alpine`) and CI remain untouched.

> **Why `/health` for Health Check Path?** `/health` confirms Express is bound on `0.0.0.0:$PORT`, while `/ready` verifies live Neon SQL connectivity (`SELECT 1`). Using `/health` avoids Render health-check timeouts while Neon wakes from idle suspension.

### Render Environment Variables

| Variable | Required | Placeholder / Example | Notes |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | **Yes** | `production` | Enables production security enforcement |
| `DEPLOYMENT_ENV` | **Yes** | `cloud` | Marks environment as standalone cloud |
| `NODE_VERSION` | **Yes** | `24` | Pins supported Node.js 24 LTS on Render |
| `DATABASE_URL` | **Yes** | `postgres://<USER>:<PASSWORD>@<NEON_HOST>/<DB>?sslmode=require` | Neon Singapore connection string |
| `JWT_SECRET` | **Yes** | `<YOUR_STRONG_RANDOM_JWT_SECRET>` | Min 16 chars; startup fails if missing or placeholder |
| `REGISTRATION_INVITE_CODE` | **Yes** | `<YOUR_STRONG_REGISTRATION_INVITE_CODE>` | Min 12 chars; required for `/api/auth/register` in cloud mode |
| `CORS_ORIGIN` | **Yes** | `https://<YOUR_VERCEL_APP>.vercel.app` | Comma-separated allowed frontend browser origins |
| `ALERTMANAGER_WEBHOOK_TOKEN` | **Yes** | `<YOUR_RANDOM_WEBHOOK_TOKEN>` | Protects `POST /api/incidents/webhook` |
| `DATABASE_SSL` | Optional | `true` | Only needed if `DATABASE_URL` omits `sslmode` |
| `GEMINI_API_KEY` | Optional | *(leave unset for ₹0)* | Rule-based heuristic RCA (`rule-based-engine`) works without paid AI keys |
| `OPENAI_API_KEY` | Optional | *(leave unset for ₹0)* | Rule-based heuristic RCA works without paid AI keys |

---

## 5. Frontend Deployment — Vercel Free

Import the repository into Vercel as a **New Project**:

| Setting | Recommended Value |
| :--- | :--- |
| **Framework Preset** | `Vite` |
| **Root Directory** | `.` (repository root) |
| **Build Command** | `npm run build` |
| **Output Directory** | `dist` |
| **Plan** | **Hobby (Free)** |

### Vercel Environment Variables

| Variable | Required | Placeholder / Example | Notes |
| :--- | :---: | :--- | :--- |
| `VITE_API_BASE_URL` | **Yes** | `https://<YOUR_RENDER_SERVICE>.onrender.com` | Public Render backend URL (trailing slashes normalized) |

> **Security Note:** Never place backend secrets (`JWT_SECRET`, `DATABASE_URL`, `REGISTRATION_INVITE_CODE`, `ALERTMANAGER_WEBHOOK_TOKEN`, AI keys) in `VITE_*` variables—Vite bundles `VITE_*` values into client JavaScript.

---

## 6. Public Registration Security & Workspace Model

1. **Invite-Code Protection:**
   - In cloud deployments (`DEPLOYMENT_ENV=cloud`), `POST /api/auth/register` enforces `REGISTRATION_INVITE_CODE` using constant-time SHA-256 comparison (`crypto.timingSafeEqual`).
   - `GET /api/auth/config` exposes only `{ invite_required: true|false }`—never the invite code itself.
   - Ordinary login (`POST /api/auth/login`) does not require an invite code.
2. **Shared Operator Workspace Limitations:**
   - Tasks (`/api/tasks`) are scoped per user (`user_id`).
   - **Incidents, RCA reports, and remediation audit logs are shared across all authenticated operators** in the workspace (HealOps MVP uses a single-workspace model rather than multi-tenant RBAC).
   - Only share `REGISTRATION_INVITE_CODE` with trusted operators or evaluators.
3. **Public Endpoints vs. Authenticated Endpoints:**
   - Public probe endpoints: `GET /health` and `GET /ready` (no credentials or internal URLs disclosed).
   - In cloud mode, `GET /api/system/status`, `GET /status`, and `GET /metrics` require a valid operator JWT (`401 Unauthorized` when unauthenticated).
   - `POST /api/incidents/webhook` requires the `ALERTMANAGER_WEBHOOK_TOKEN` Bearer secret.

---

## 7. Operator & Teacher/Evaluator Account Onboarding

1. **First Operator Account:**
   - Open `https://<YOUR_VERCEL_APP>.vercel.app/login`.
   - Switch to **Create Workspace**, enter your name, email, password, and the `REGISTRATION_INVITE_CODE` configured on Render.
   - Click **Create Reliability Workspace**.
2. **Teacher / Reviewer Account Creation:**
   - Either share your Vercel URL and `REGISTRATION_INVITE_CODE` privately with your professor/evaluator so they can register via **Create Workspace**, OR pre-create a dedicated evaluator account via **Create Workspace** and share those credentials privately out-of-band (never commit account credentials into Git).
3. **Rule-Based RCA Without Paid AI APIs:**
   - Leave `GEMINI_API_KEY` and `OPENAI_API_KEY` unset on Render. Triggering RCA on an ingested incident executes `rule-based-engine` (`healops-heuristic-v1`) at zero cost and honestly displays `low (40%)` confidence when Prometheus is unreachable.

---

## 8. Free-Tier Limitations & Future K3s Path

- **Render Free Limitations:** Spins down after 15 minutes of inactivity (30–50s cold-start on next request); 512 MB RAM; ephemeral filesystem; 750 free instance hours/month.
- **Neon Free Limitations:** Suspends compute after 5 minutes of inactivity (1–2s wake-up delay on first SQL query); 0.5 GB storage.
- **Local Kubernetes Demo:** Full Prometheus scraping, Alertmanager routing, Grafana monitoring, and human-approved `healops-backend` rolling restarts remain fully supported locally via `k8s/` and `docker-compose.yml`.
- **Future K3s Cloud Migration:** Deploying the `k8s/` manifests on a single-node **K3s** VPS restores full in-cluster Prometheus telemetry and Kubernetes RBAC self-healing without application rewrites.
