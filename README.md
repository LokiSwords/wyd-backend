# Loki Automation — Backend

REST API for the Loki Automation platform. Handles authentication, license management, concurrent-instance enforcement, and the macro definitions the agent executes.

Built with **Hono**, **TypeScript**, **Drizzle ORM** and **PostgreSQL**. Deployed on Railway.

## Role in the platform

| Repo | Stack | Responsibility |
|------|-------|----------------|
| [desktop](https://github.com/LokiSwords/desktop) | Electron + React + TypeScript | UI, authentication, agent orchestration |
| **backend** (this repo) | Hono + PostgreSQL + Drizzle | REST API — auth, licensing, macros |
| [agent](https://github.com/LokiSwords/agent) | Python + Windows API | Screen reading and input simulation |

Both the desktop client and the agent talk to this API directly.

## Routes

```
src/
├── routes/
│   ├── auth.ts       # License login, password reset
│   ├── admin.ts      # License CRUD (admin-only, JWT protected)
│   ├── macros.ts     # Macro definitions
│   ├── templates.ts  # Screen-matching templates served to the agent
│   └── agent/        # Agent tick endpoint — receives state, returns the next objective
├── db/               # Drizzle schema and migrations
├── middleware/       # Auth, instance enforcement
└── lib/
```

## Licensing model

Each license is a **token** plus a bcrypt-hashed **password**, auto-generated on creation and emailed to the owner.

- **`maxInstances`** caps how many agent instances may run concurrently for a license. Sessions are keyed by an `instanceId` the agent sends as an `X-Instance-ID` header, with a 60-second TTL. If the cap is exceeded, every session for that license is terminated and the new instance receives `MAX_INSTANCES_EXCEEDED` (HTTP 429).
- **Password reset** — the client submits their token, receives an 8-character code by email, then sets a new password with it.
- **Renewal** extends the expiry and keeps the existing password. A license with no `expiresAt` never expires.

The TTL-based session approach means enforcement survives crashed or force-killed clients: a session that stops ticking expires on its own rather than holding a slot forever.

## Request flow

```
Desktop login (token + password)
        ↓
Agent starts, generates instanceId, sends it as X-Instance-ID
        ↓
Agent POSTs game state to /agent/tick
        ↓
Backend validates the license, enforces maxInstances, returns the next objective
        ↓
Agent executes it and ticks again
```

The backend holds the decision logic — the agent reports state and executes what it's told, which keeps behavior changes server-side and out of the distributed client.

## Running locally

```bash
docker compose up -d      # PostgreSQL 16 on port 5433

cp .env.example .env      # set ADMIN_USERNAME, ADMIN_PASSWORD, ADMIN_JWT_SECRET
npm install
npm run db:push           # sync the Drizzle schema
npm run db:seed           # dev license — token: dev-token-123, password: dev123
npm run dev               # http://localhost:3000
```

## Scripts

| Command | What it does |
|---------|--------------|
| `npm run dev` | Migrate, then start with watch mode |
| `npm run db:push` | Push the schema to the database |
| `npm run db:studio` | Open Drizzle Studio |
| `npm run db:seed` | Seed a development license |
| `npm run db:seed:prod` | Seed the production sysadmin license — run **once**, prints credentials that are not shown again |

## Environment

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | PostgreSQL connection string (set automatically by Railway) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Admin panel credentials |
| `ADMIN_JWT_SECRET` | JWT signing secret — generate with `openssl rand -hex 32` |
| `ALLOWED_ORIGINS` | Extra CORS origins, comma-separated (optional) |
| `SMTP_*` | Email delivery for license credentials and reset codes (optional) |

## Documentation

API reference, database schema, and instance-enforcement details are in [docs](https://github.com/LokiSwords/docs).
