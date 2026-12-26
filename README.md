# I API

A CRM backend system with **WhatsApp Business Cloud API** and **Instagram Messaging API** integrations for managing customer conversations. Built with **Express.js**, **Prisma**, **PostgreSQL**, **BullMQ**, and **Socket.IO**.

## Architecture Overview

```
┌─────────────┐     ┌──────────────┐     ┌────────────┐
│   Flutter   │◄───►│  Express API │◄───►│ PostgreSQL │
│   Frontend  │     │  (Port 1414) │     │  (Prisma)  │
└─────────────┘     └──────┬───────┘     └────────────┘
       │                   │                    ▲
       │ WebSocket         │ BullMQ             │
       ▼                   ▼                    │
┌─────────────┐     ┌──────────────┐            │
│  Socket.IO  │◄────│ BullMQ Queue │────────────┘
│  (Real-time)│     │   (Redis)    │
└─────────────┘     └──────┬───────┘
                           │
              ┌────────────┼────────────┐
              ▼            ▼            ▼
       ┌──────────┐ ┌──────────┐ ┌──────────┐
       │ Message  │ │ Status   │ │Broadcast │
       │ Worker   │ │ Worker   │ │ Worker   │
       └──────────┘ └──────────┘ └──────────┘
                           │
                           ▼
                  ┌────────────────┐
                  │  Meta WhatsApp │
                  │  Cloud API     │
                  └────────────────┘
```

The system runs **4 concurrent Node.js processes**:
- **Main API Server** — Express REST API + Socket.IO real-time server
- **Message Worker** — Processes incoming/outgoing WhatsApp messages
- **Status Worker** — Processes message delivery status updates
- **Broadcast Worker** — Processes broadcast messages

## Prerequisites

- **Node.js** >= 18
- **PostgreSQL** — database
- **Redis** — BullMQ job queue backend
- **Docker** (optional, for running Redis)
- **Meta WhatsApp Business Account** — with access to WhatsApp Cloud API

## Environment Variables

Copy `.env.example` to `.env` and fill in your values. All required variables are documented with descriptions in the example file.

## Installation & Setup

```bash
# Clone the repository
git clone <repo-url>
cd I-locale-Backend

# Install dependencies
npm install

# Set up environment variables
cp .env.example .env

# Run database migrations
npx prisma migrate dev

# Generate Prisma client
npx prisma generate

# Seed the database with default roles and admin/manager users
npm run seed
```

### Start Redis

Using Docker (recommended):

```bash
docker run -d -p 6379:6379 --name redis redis
```

## Running the Project

Run each process in a separate terminal:

```bash
# Terminal 1 — Main API Server
npm run dev

# Terminal 2 — Message Worker
npm run worker:messages

# Terminal 3 — Status Worker
npm run worker:status

# Terminal 4 — Broadcast Worker
npm run worker:brodcast
```

### WhatsApp Webhook Tunnel

To expose your local server for Meta's webhook callbacks:

```bash
npx cloudflared tunnel --url http://localhost:1414
```

Take the generated URL and paste it in the Meta WhatsApp webhook settings (append `/api/webhooks/whatsapp`).

### Instagram Messaging Setup

The backend receives Instagram DMs at `/webhook/instagram` (also available at `/webhooks/instagram` and `/api/webhook/instagram`). Configure each Meta app to use the same verify token as `VERIFY_TOKEN_WEBHOOK` and subscribe its Instagram Professional account to the `messages` webhook field. The app secret is stored per company with its Instagram credentials so webhook signatures are checked against the Meta app that owns the account.

Use Instagram Messaging with Facebook Login for an Instagram Professional account linked to a Facebook Page. The app needs `instagram_manage_messages`; the Page access token must belong to a user with messaging access to the linked Page. Advanced Access and App Review are required when serving accounts you do not own or manage. See Meta's [Instagram Messaging guide](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/send-message) and [webhook setup guide](https://developers.facebook.com/docs/instagram-platform/webhooks).

In the Meta App Dashboard, configure the Instagram Messaging product and generate a Page Access Token for the Facebook Page linked to the Instagram Professional account. Save the Instagram Professional Account ID, Page Access Token, and Meta App Secret using `PATCH /api/companies/:id/instagram`:

```json
{
  "instagramAccountId": "INSTAGRAM_PROFESSIONAL_ACCOUNT_ID",
  "instagramAccessToken": "PAGE_ACCESS_TOKEN",
  "metaAppSecret": "META_APP_SECRET"
}
```

The access token and Meta App Secret are never returned by the settings endpoint; it only reports whether each is configured. Instagram conversations are included in `GET /api/chats` and can be filtered with `?channel=INSTAGRAM`. Replies use the existing `POST /api/chats/:chatId/messages` endpoint and currently support text messages only. Instagram customers are identified by their Instagram-scoped user ID and may not have a phone number.

## Available Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Start API server with hot-reload |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run seed` | Seed database with roles and default users |
| `npm run worker:messages` | Start message processing worker |
| `npm run worker:status` | Start status update worker |
| `npm run worker:brodcast` | Start broadcast worker |
| `npm run test` | Run test suite (Vitest) |
| `npm run test:watch` | Run tests in watch mode |

### Production

```bash
npm run build
node dist/index.js
node dist/workers/message.worker.js
node dist/workers/status.worker.js
node dist/workers/brodcast.worker.js
```

## API Documentation

Interactive Swagger documentation is available at `/docs` when running in development mode.

### Requests

Requests are company-scoped and each request is linked to exactly one deal. Agents without
`READ_ALL_REQUESTS` see only requests assigned to them. Incoming WhatsApp messages reuse
the customer's open request, or reopen a recently closed request for up to 30 days by
default; after that period a new request and deal are created.

| Method and path | Permission | Purpose |
|---|---|---|
| `GET /api/requests?page=1&limit=20` | Authenticated | List visible requests |
| `GET /api/requests/:id` | Authenticated | Request, deal, customer, chat, and assignment history |
| `POST /api/requests` | `CREATE_REQUEST` | Create a request and deal manually |
| `POST /api/requests/:id/assign` | `ASSIGN_REQUESTS` | Manually assign an open request |
| `POST /api/requests/:id/close` | Assignee or `ASSIGN_REQUESTS` | Close the request |
| `POST /api/requests/pull` | Online `RECEIVE_REQUESTS` user | Request a new queued request |
| `GET /api/requests/pulls` | `ASSIGN_REQUESTS` | List pending requests for a new assignment |
| `POST /api/requests/pull/:id/approve` | `ASSIGN_REQUESTS` | Assign the oldest queued request to the requester |
| `POST /api/requests/pull/:id/reject` | `ASSIGN_REQUESTS` | Reject the request for a new assignment |
| `GET /api/requests/settings` | `MANAGE_DISTRIBUTION_SETTINGS` | Read company distribution settings |
| `PATCH /api/requests/settings` | `MANAGE_DISTRIBUTION_SETTINGS` | Update company distribution settings |
| `PATCH /api/users/me/availability` | Authenticated | Set the current user to `BUSY` |

Manual creation for a new customer:

```json
{
  "phone": "+201012345678",
  "name": "عميل جديد"
}
```

For an existing customer, send `customerId` instead of `phone`. Optional manual assignment
requires `ASSIGN_REQUESTS`:

```json
{
  "customerId": "customer-uuid",
  "assignedToId": "agent-uuid"
}
```

Request another request and set distribution settings:

```json
{ "reason": "جاهز لاستقبال طلب جديد" }
```

Manually assign an open request:

```json
{ "userId": "agent-uuid" }
```

```json
{
  "reopenAfterDays": 30,
  "maxOpenPerAgent": 10
}
```

Availability uses `{"availability":"BUSY"}`. Socket connection marks an offline agent online;
disconnect marks them offline after a 30-second reconnect grace. The API emits
`availabilityChanged`, `requestCreated`, `requestReopened`, `requestAssigned`, `requestUpdated`,
`requestClosed`, `pullRequestCreated`, `pullRequestApproved`, and
`pullRequestRejected` events.

The migration `prisma/migrations/20261116100000_create_requests_system/migration.sql`
adds the request schema and backfills requests for existing active chats/deals.
`prisma/migrations/20261116143000_update_pull_request_flow/migration.sql` makes pull
requests independent of an existing request and removes acknowledgement/timeout columns.
Review and apply both through the normal deployment process; do not run them against a
shared database as an ad-hoc local operation.

## Project Structure

```
src/
├── api/                      # REST API route modules
│   ├── requests/             # Company-scoped request queue, assignment, and pull workflows
│   ├── admin/                # Admin auth (login, password reset, invite)
│   ├── auth/                 # Magic-link auth for sales agents
│   ├── chatbot/              # AI chatbot (Gemini streaming)
│   ├── companies/            # Company CRUD
│   ├── departments/          # Department CRUD
│   ├── roles/                # Role CRUD with permissions
│   ├── tasks/                # Task CRUD and assignment
│   ├── teams/                # Team CRUD
│   ├── users/                # User management
│   ├── webhooks/             # Meta WhatsApp webhook receiver
│   └── whatsapp/             # Chat CRUD, messaging, dashboard stats
├── config/
│   ├── swagger.ts            # Swagger/OpenAPI definition
│   └── swagger-routes.ts     # Route annotations for Swagger
├── constants/
│   ├── cors.ts               # CORS origin configuration
│   ├── permissions.ts        # Permission constants
│   └── roles.ts              # Role names
├── jobs/
│   └── message.jobs.ts       # Job enqueue helpers
├── lib/
│   ├── prisma.ts             # Prisma client singleton
│   └── redis.ts              # Redis connection
├── middlewares/
│   ├── errorHandler.ts       # Global error handler
│   ├── protectRoutes.ts      # JWT auth, RBAC middleware
│   └── validate.ts           # Zod schema validation middleware
├── queues/
│   ├── index.ts              # Queue index
│   ├── message.event.ts      # Queue event listeners (Socket.IO)
│   └── message.queue.ts      # BullMQ queue definitions
├── seeds/                    # Database seed scripts
├── types/                    # TypeScript type definitions
├── utils/
│   ├── appError.ts           # Custom error class
│   ├── convertFile.ts        # FFmpeg/Sharp media conversion
│   ├── email.ts              # Nodemailer email sender
│   ├── jwt.ts                # JWT sign/verify utilities
│   ├── password.ts           # Password hashing (bcrypt)
│   ├── responseHandler.ts    # Standard response helpers
│   ├── s3.ts                 # AWS S3 upload utility
│   ├── taskHelper.ts         # Task overdue detection
│   ├── upload.ts             # Multer file upload config
│   └── whatsapp.ts           # WhatsApp Cloud API calls
├── views/emails/             # EJS email templates
├── workers/                  # BullMQ workers
│   └── processors/           # Worker job processors
├── app.ts                    # Express app setup
├── env.ts                    # Zod-validated environment schema
├── index.ts                  # Entry point
└── socket.ts                 # Socket.IO server
```

## Database Schema

The PostgreSQL database is managed through Prisma and includes:

| Model | Description |
|---|---|
| **User** | Internal staff accounts (admin, manager, agent) |
| **Role** | Roles with granular permission arrays (29 permissions) |
| **Customer** | External WhatsApp contacts |
| **Chat** | Conversation threads linked to users and customers |
| **Message** | Individual messages (text, media, etc.) |
| **RefreshToken** | JWT refresh token tracking with revocation |
| **Task** | Assignable tasks with status and deadlines |
| **Company** | Organization-level entity |
| **Department** | Department within a company |
| **Team** | Team within a department |
| **Request** | Company-scoped incoming customer request linked to one deal and chat |
| **RequestAssignment** | Assignment, pull approval, reopen, and manual-creation history; legacy rejection/timeout actions are retained |
| **PullRequest** | Requests for a new queued assignment, reviewed by request assigners |
| **RequestDistributionSettings** | Per-company reopen and capacity settings |

## Authentication

- **Sales Agents**: Passwordless magic-link authentication via email
- **Admins**: Email + password authentication
- **JWT**: Short-lived access tokens (1 day) + long-lived refresh tokens (30 days) with hashed storage, revocation, and reuse detection

## Key Features

- **WhatsApp Integration**: Send/receive text, images, video, audio, documents, locations, and contacts via Meta Graph API
- **Real-time Chat**: Socket.IO for live message delivery and status updates to frontend clients
- **RBAC**: 5 roles with 29 granular permissions
- **Request Distribution**: Online-agent assignment, FIFO queueing, capacity limits, and pull requests for a new assignment
- **AI Chatbot**: Google Gemini integration via Vercel AI SDK for streaming responses
- **Media Processing**: FFmpeg audio conversion + Sharp image processing + S3/Supabase storage
- **Task Management**: Create, assign, and track tasks with auto-overdue detection
- **Email Notifications**: Nodemailer with EJS templates (password reset, invitations, role changes)

## Testing

```bash
npm test           # Run all tests
npm run test:watch # Run tests in watch mode
```

Tests use **Vitest** + **Supertest** with mocked Prisma, Redis, and BullMQ.

## Tech Stack

| Category | Technology |
|---|---|
| Runtime | Node.js, TypeScript |
| Framework | Express.js v5 |
| Database | PostgreSQL + Prisma ORM |
| Queues | BullMQ (Redis) |
| Real-time | Socket.IO |
| Auth | JWT + bcrypt |
| Validation | Zod |
| AI | Google Gemini (Vercel AI SDK) |
| File Storage | AWS S3 / Supabase Storage |
| Media | Sharp, FFmpeg |
| Email | Nodemailer + EJS |
| Testing | Vitest, Supertest |
| Docs | Swagger (OpenAPI 3.0) |
