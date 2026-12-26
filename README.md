# I CRM Backend

REST + real-time backend for a multi-company CRM. It connects sales teams to customers across **WhatsApp Business Cloud API**, **Instagram Messaging**, and **supplier WhatsApp chats**, and includes request distribution, deals and pipelines, tasks, calls (PBX), ad-attribution tracking (Meta / TikTok), and push notifications.

Built with **Express 5**, **TypeScript**, **Prisma + PostgreSQL**, **BullMQ + Redis**, and **Socket.IO**.

---

## Table of Contents

- [Features](#features)
- [Architecture](#architecture)
- [Tech Stack](#tech-stack)
- [Getting Started](#getting-started)
- [Configuration](#configuration)
- [Running the Services](#running-the-services)
- [Scripts](#scripts)
- [Project Structure](#project-structure)
- [API Documentation](#api-documentation)
- [Integrations](#integrations)
- [Authentication & Authorization](#authentication--authorization)
- [Testing](#testing)
- [Deployment](#deployment)
- [Contributing](#contributing)

---

## Features

- **Multi-company** — all data is company-scoped; company-level Meta/WhatsApp/Instagram credentials are stored per company.
- **Messaging** — send and receive text, image, video, audio, document, location and contact messages; message templates; broadcasts; group chats; direct employee-to-employee messages; internal messages.
- **Request distribution** — incoming customer requests are assigned to online agents, queued FIFO, capped by per-agent capacity, and can be reopened or pulled by agents.
- **Deals & pipelines** — deal stages, confirmation flow, auto-loss rules, and travel reminders.
- **Customers** — profiles, notes (with attachments), status, and phone-visibility rules.
- **Tasks** — create, assign and track tasks with automatic overdue detection.
- **Calls** — PBX integration, inbound call routing, call recording sources, and internal calls.
- **Attribution** — tracking links and conversion events for Meta (Facebook) and TikTok.
- **Real-time** — Socket.IO events for messages, statuses, availability and request changes.
- **Push notifications** — FCM (Android/web) and APNs (iOS), with device-token cleanup.
- **Auth** — passwordless magic-link login for sales agents, email/password for admins, JWT access + rotating refresh tokens.
- **RBAC** — five roles with granular permissions.
- **Media** — FFmpeg audio conversion, Sharp image processing, storage on AWS S3 or Supabase Storage.
- **AI** — Google Gemini chatbot via the Vercel AI SDK, with streaming responses.
- **API docs** — Swagger UI served at `/docs`.

## Architecture

```
            ┌─────────────────┐
            │ Frontend clients │  (Flutter / web / mobile)
            └───────┬─────────┘
          REST      │      WebSocket (Socket.IO)
        ┌───────────┴───────────┐
        ▼                       ▲
┌──────────────────────────────────────────┐        ┌──────────────────┐
│  Express API  (src/index.ts)             │◄──────►│  PostgreSQL      │
│  + Socket.IO + in-process schedulers     │ Prisma └──────────────────┘
│  + embedded BullMQ workers               │
└──────┬───────────────────────────────────┘
       │ enqueue / consume
       ▼
┌──────────────┐     ┌──────────────────────────────────────────┐
│    Redis     │◄───►│ Workers: message · status · broadcast ·  │
│   (BullMQ)   │     │ meta · tiktok · supplier-wa              │
└──────────────┘     └──────────────────┬───────────────────────┘
                                        ▼
                       Meta WhatsApp / Instagram / TikTok / FCM / APNs
```

- The **API process** serves HTTP and Socket.IO, starts the schedulers, and imports the core BullMQ workers (`src/index.ts`).
- **Dedicated worker entry points** exist for the message, status, broadcast and supplier-WhatsApp queues so they can run as separate processes in production (see [Running the Services](#running-the-services)).

## Tech Stack

| Category | Technology |
|---|---|
| Runtime | Node.js ≥ 18, TypeScript (ES modules) |
| HTTP | Express 5, Helmet, CORS, HPP, compression, express-rate-limit |
| Database | PostgreSQL, Prisma ORM |
| Queues | BullMQ on Redis (ioredis) |
| Real-time | Socket.IO |
| Validation | Zod |
| Auth | JWT (jsonwebtoken), bcrypt |
| Storage | AWS S3, Supabase Storage |
| Media | Sharp, FFmpeg (fluent-ffmpeg, ffmpeg-static), Multer |
| Email | Nodemailer + EJS templates |
| Push | firebase-admin (FCM), APNs service |
| AI | Google Gemini via `@ai-sdk/google` and `ai` |
| Docs | swagger-jsdoc + swagger-ui-express (OpenAPI 3) |
| Testing | Vitest, Supertest |
| Logging | Pino, Morgan |

## Getting Started

### Prerequisites

- **Node.js** 18 or newer
- **PostgreSQL** (a version supported by Prisma 6)
- **Redis**
- **FFmpeg** on your `PATH` (required for audio conversion; `ffmpeg-static` is a fallback)
- Optional: Docker, for running PostgreSQL and Redis locally

### Installation

```bash
git clone https://github.com/ShorokMagdy3/I-CRM.git
cd I-CRM          # or the directory name you cloned into

npm ci            # use ci for a reproducible install from package-lock.json

cp .env.example .env   # then fill in the values (see Configuration)

npx prisma generate
npx prisma migrate dev   # applies all migrations to your local database
```

### Start Local Dependencies

```bash
# Redis
docker run -d --name redis -p 6379:6379 redis

# PostgreSQL (example)
docker run -d --name postgres -p 5432:5432 \
  -e POSTGRES_USER=user -e POSTGRES_PASSWORD=password -e POSTGRES_DB=ilocale \
  postgres:16
```

> **Note:** `npm run seed` points to `src/seeds/seed.ts`, but the `src/seeds/` directory is git-ignored (it can contain credentials) and is not part of the repository. Create your initial roles and admin user manually or provide your own seed file before using that script.

## Configuration

All configuration is read and validated at startup in [`src/env.ts`](src/env.ts) with Zod. The server will fail fast if a required variable is missing.

Copy [`.env.example`](.env.example) to `.env` and set the values. The main groups are:

| Group | Variables | Notes |
|---|---|---|
| App | `NODE_ENV`, `PORT`, `DATABASE_URL` | `PORT` defaults to `1414` in the example file |
| Frontend / CORS | `FLUTTER_URL`, `FRONTEND_URL`, `ALLOWED_ORIGINS`, `BACKEND_URL` | Comma-separated origins for `ALLOWED_ORIGINS` |
| Auth | `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_REFRESH_SECRET`, `JWT_REFRESH_EXPIRES_IN` | Use long, random secrets in every environment |
| Email | `EMAIL_FROM`, `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USERNAME`, `EMAIL_PASSWORD`, … | SMTP settings for magic links, invitations, resets |
| WhatsApp | `WHATSAPP_TOKEN`, `VERIFY_TOKEN_WEBHOOK`, `WHATS_APP_NUMBER_ID`, `WHATS_APP_BUSINESS_ID`, `META_APP_SECRET` | Webhook verification and Cloud API calls |
| Storage | `AWS_*` (optional), `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_BUCKET_NAME` | Supabase is the fallback when AWS is not set |
| AI | `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini chatbot |
| Redis | `REDIS_HOST`, `REDIS_PORT`, `REDIS_USERNAME`, `REDIS_PASSWORD` | Defaults to `127.0.0.1:6379` |
| TikTok / Facebook | `TIKTOK_*`, `FACEBOOK_*` | Optional; only needed for ad attribution and conversion events |

Never commit `.env`. It is listed in `.gitignore`.

## Running the Services

Start the API and any workers you need. In development, each runs in its own terminal:

```bash
npm run dev                  # API server + Socket.IO, hot reload (port from PORT, default 1414)
npm run worker:messages      # message queue worker
npm run worker:status        # message status worker
npm run worker:brodcast      # broadcast worker
npm run worker:suppliers-wa  # supplier WhatsApp worker
```

### Exposing the Webhook Locally

Meta needs a public HTTPS URL to deliver webhooks. Use a tunnel:

```bash
npm run tunnel               # cloudflared tunnel --url http://localhost:1414
```

Paste the generated URL into the Meta app's webhook settings, with the path `/api/webhooks/whatsapp`. Use the same value as `VERIFY_TOKEN_WEBHOOK` for verification. Other aliases such as `/webhook/instagram` are also accepted.

## Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Start the API in watch mode (`tsx watch src/index.ts`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled API (`node dist/index.js`) |
| `npm run start:messages` | Run the compiled message worker |
| `npm run start:status` | Run the compiled status worker |
| `npm run start:broadcast` | Run the compiled broadcast worker |
| `npm run start:suppliers-wa` | Run the compiled supplier WhatsApp worker |
| `npm run worker:*` | Run the same workers from TypeScript source (development) |
| `npm test` | Run the Vitest test suite once |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run seed` | Seed roles/users (requires your own `src/seeds/seed.ts`, see above) |
| `npm run tunnel` | Expose the local server via Cloudflare Tunnel |

## Project Structure

```
.
├── prisma/
│   ├── schema.prisma          # Data model
│   └── migrations/            # Versioned SQL migrations
├── src/
│   ├── api/                   # Feature modules: routes, controllers, services, schemas
│   │   ├── admin/             #   Admin login, password reset, invitations
│   │   ├── auth/              #   Magic-link login for sales agents
│   │   ├── calls/             #   PBX calls and call routing
│   │   ├── chatbot/           #   Gemini-powered chatbot
│   │   ├── companies/         #   Company settings and integration credentials
│   │   ├── customers/         #   Customer profiles, notes, status
│   │   ├── deals/             #   Deals, confirmation flow, auto-loss, reminders
│   │   ├── groups/            #   Group chats
│   │   ├── requests/          #   Request queue, assignment, pull requests
│   │   ├── tasks/             #   Tasks and assignment
│   │   ├── tracking/          #   Tracking links and conversion events
│   │   ├── webhooks/          #   Meta webhook receivers (WhatsApp, Instagram)
│   │   ├── whatsapp/          #   Chats, messages, templates, usage
│   │   └── …                  #   departments, teams, roles, users, notifications, etc.
│   ├── config/                # Swagger/OpenAPI setup
│   ├── constants/             # Roles, permissions, CORS, WhatsApp constants
│   ├── jobs/                  # Job enqueue helpers
│   ├── lib/                   # Prisma, Redis, auth cache, token helpers
│   ├── middlewares/           # protect/authorize, validation, error handling
│   ├── queues/                # BullMQ queue definitions
│   ├── services/              # Integrations: WhatsApp, Instagram, TikTok, Facebook,
│   │                          #   PBX, Supplier WhatsApp, FCM/APNs, email, reminders
│   ├── utils/                 # Shared helpers (S3, uploads, phone normalization, …)
│   ├── views/emails/          # EJS email templates
│   ├── workers/               # BullMQ worker entry points and processors
│   ├── __tests__/             # Shared test setup and helpers
│   ├── app.ts                 # Express app: middleware and route mounting
│   ├── env.ts                 # Zod-validated environment
│   ├── index.ts               # Process entry point (server, schedulers, workers)
│   └── socket.ts              # Socket.IO server
├── .github/workflows/         # CI/CD (deploy on push)
├── .env.example
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## API Documentation

- **Interactive docs (Swagger UI):** `GET /docs` (available outside production)
- **OpenAPI JSON:** `GET /docs.json`
- **Base path:** `/api`

Most endpoints require a bearer access token:

```http
Authorization: Bearer <access_token>
```

Responses use a standard envelope from `src/utils/responseHandler.ts`, and errors go through `src/middlewares/errorHandler.ts`.

### Example: Requests

Requests are company-scoped, and each request is linked to exactly one deal. Agents without `READ_ALL_REQUESTS` see only requests assigned to them.

| Method and path | Permission | Purpose |
|---|---|---|
| `GET /api/requests` | Authenticated | List visible requests (paginated) |
| `GET /api/requests/:id` | Authenticated | Request, deal, customer, chat and assignment history |
| `POST /api/requests` | `CREATE_REQUEST` | Create a request and deal manually |
| `POST /api/requests/:id/assign` | `ASSIGN_REQUESTS` | Manually assign an open request |
| `POST /api/requests/:id/close` | Assignee or `ASSIGN_REQUESTS` | Close a request |
| `POST /api/requests/pull` | `RECEIVE_REQUESTS`, online | Ask for a new queued request |
| `GET /api/requests/pulls` | `ASSIGN_REQUESTS` | List pending pull requests |
| `POST /api/requests/pull/:id/approve` | `ASSIGN_REQUESTS` | Assign the oldest queued request to the requester |
| `POST /api/requests/pull/:id/reject` | `ASSIGN_REQUESTS` | Reject a pull request |
| `GET /api/requests/settings` | `MANAGE_DISTRIBUTION_SETTINGS` | Read distribution settings |
| `PATCH /api/requests/settings` | `MANAGE_DISTRIBUTION_SETTINGS` | Update distribution settings |
| `PATCH /api/users/me/availability` | Authenticated | Set availability (e.g. `{"availability":"BUSY"}`) |

Create a request for a new customer:

```json
{
  "phone": "+201012345678",
  "name": "New customer"
}
```

For an existing customer, send `customerId` instead of `phone`. Optional manual assignment requires `ASSIGN_REQUESTS`:

```json
{
  "customerId": "customer-uuid",
  "assignedToId": "agent-uuid"
}
```

Distribution settings:

```json
{
  "reopenAfterDays": 30,
  "maxOpenPerAgent": 10
}
```

Incoming WhatsApp messages reuse a customer's open request, or reopen a recently closed one (within `reopenAfterDays`, default 30). Otherwise a new request and deal are created.

### Real-time Events (Socket.IO)

The server emits events such as `availabilityChanged`, `requestCreated`, `requestReopened`, `requestAssigned`, `requestUpdated`, `requestClosed`, `pullRequestCreated`, `pullRequestApproved`, and `pullRequestRejected`. A socket connection marks the agent online; disconnecting marks them offline after a 30-second reconnect grace period.

## Integrations

### WhatsApp Cloud API

1. Create a Meta app with the WhatsApp product and obtain a permanent access token.
2. Set `VERIFY_TOKEN_WEBHOOK` to the same value you enter in Meta's webhook configuration.
3. Expose the server (see [Exposing the Webhook Locally](#exposing-the-webhook-locally)) and subscribe to the `messages` field.
4. Store per-company WhatsApp settings through the companies and company-numbers endpoints.

### Instagram Messaging

Instagram DMs are received at `/webhook/instagram` (also `/webhooks/instagram` and `/api/webhook/instagram`).

1. In the Meta App Dashboard, add the Instagram Messaging product and generate a Page Access Token for the Facebook Page linked to the Instagram Professional account.
2. Subscribe the account to the `messages` webhook field, using the same verify token as `VERIFY_TOKEN_WEBHOOK`.
3. Save the credentials per company with `PATCH /api/companies/:id/instagram`:

   ```json
   {
     "instagramAccountId": "INSTAGRAM_PROFESSIONAL_ACCOUNT_ID",
     "instagramAccessToken": "PAGE_ACCESS_TOKEN",
     "metaAppSecret": "META_APP_SECRET"
   }
   ```

The access token and app secret are never returned by the settings endpoint; it only reports whether each is configured. Webhook signatures are checked against the Meta app that owns the account.

Requirements and notes:

- The app needs the `instagram_manage_messages` permission.
- **Advanced Access and App Review** are required to serve accounts you do not own or manage.
- Instagram conversations appear in `GET /api/chats` and can be filtered with `?channel=INSTAGRAM`.
- Replies use `POST /api/chats/:chatId/messages` and currently support **text only**.
- Instagram customers are identified by their Instagram-scoped user ID and may have no phone number.

References: [Instagram Messaging guide](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/send-message) · [Instagram webhook setup](https://developers.facebook.com/docs/instagram-platform/webhooks)

### Other Integrations

- **TikTok & Meta ads attribution** — `src/services/tiktok`, `src/services/facebook`, `src/services/attribution`, configured via `TIKTOK_*` and `FACEBOOK_*` variables.
- **PBX calls** — `src/services/pbx`, `src/services/calls`.
- **Supplier WhatsApp** — `src/services/supplierWhatsapp`, run by its own worker.
- **Push notifications** — FCM via `firebase-admin` and APNs via `src/services/apns.service.ts`.

## Authentication & Authorization

- **Sales agents:** passwordless magic-link login sent by email.
- **Admins:** email and password (bcrypt-hashed).
- **Tokens:** short-lived JWT access tokens and longer-lived refresh tokens. Refresh tokens are stored hashed, can be revoked, and reuse is detected.
- **Authorization:** `protect` verifies the access token; `authorize(...)` checks the required permissions. Permissions are defined in [`src/constants/permissions.ts`](src/constants/permissions.ts) and granted through roles.
- **Roles:** `ADMIN`, `MANAGER`, `HEAD_OF_DEPARTMENT`, `TEAM_LEADER`, `USER` (see [`src/constants/roles.ts`](src/constants/roles.ts)).

## Testing

```bash
npm test             # run the full suite once
npm run test:watch   # watch mode
```

Tests use **Vitest** and **Supertest**. Tests mock external dependencies with `vi.mock`, so the suite is designed to run without a live database or Redis. Test files live next to the code they cover (`__tests__` folders) and in [`src/__tests__/`](src/__tests__/).

## Deployment

Pushing to `main` triggers [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which deploys to production over SSH:

1. `git pull --ff-only` on the server
2. `npm ci`
3. `npx prisma generate` and `npx prisma migrate deploy`
4. `npm run build`
5. Restart the `crm-api` and `crm-suppliers-wa` processes under **PM2**

A separate workflow, [`deploy-dev.yml`](.github/workflows/deploy-dev.yml), deploys the `development` branch.

Production notes:

- Run the API with `npm start` (or `node dist/index.js`) under a process manager such as PM2.
- Set `NODE_ENV=production`. This disables Swagger UI and switches logging to the `combined` format.
- Migrations are applied with `prisma migrate deploy`. Do not run `prisma migrate dev` against a shared database.
- Review new migrations as part of normal deployment; do not apply them to a shared database ad hoc.

## Contributing

1. Create a feature branch from `main` (or `development`, if the team uses it).
2. Make your change and add or update tests.
3. Run `npm run build` and `npm test` before opening a pull request.
4. Open a pull request with a clear description of what changed and why.

Keep secrets out of commits, and never put real credentials in `.env.example`.

---

## License

ISC. See `package.json`.
