# TikTok Events Manager & Ads Integration Implementation Plan

---

## A. Executive Summary

### What We Are Building
We are integrating **TikTok Events Manager** (via **TikTok Events API 2.0**) and the **TikTok Marketing Reporting API** directly with our existing **I-Locale CRM** backend.

By leveraging **TikTok Events Manager**, we bypass third-party app reviews, developer portal submission delays, and complex 3-legged OAuth 2.0 handshakes. Instead, we use a permanent, long-lived **Events API Access Token** and **Pixel/Dataset ID** generated directly inside **TikTok Ads Manager**.

### Primary Objectives
1. **WhatsApp Conversion & Lead Tracking (Write Path)**:
   Whenever a customer contacts our shared WhatsApp Business number from a TikTok ad, the CRM automatically normalizes and hashes the customer's phone number (SHA-256), extracts campaign tracking tokens, and dispatches a server-side conversion event (`Contact` / `Lead`) to TikTok Events Manager. This trains TikTok's ad delivery algorithm to optimize for high-intent WhatsApp inquiries and increases Event Match Quality (EMQ).
2. **Deterministic & Bridge Attribution**:
   Connect incoming WhatsApp chats to specific TikTok Campaigns, Ad Groups, and Ads using prefilled message tokens (`[REF-TK-<CAMPAIGN_ID>-<AD_ID>]`) and an optional fast-redirect tracking bridge for capturing the TikTok Click ID (`ttclid`).
3. **Advertising Performance Intelligence (Read Path)**:
   Ingest ad performance metrics (Spend, Impressions, Clicks, CTR, CPC, CPM) using our long-lived advertiser credentials, calculating the real **Cost Per WhatsApp Lead (CPA)** directly inside the CRM dashboard.

### High-Level Operating Model
```
┌─────────────────────────────────────────────────────────────────────────────┐
│                       TIKTOK ADS & EVENTS MANAGER                           │
│                                                                             │
│   TikTok Ads Manager        Events Manager              Reporting API v1.3  │
│   (Campaigns & Ads)         (Pixel / Events API 2.0)    (Spend & Metrics)   │
└──────────────┬────────────────────────▲─────────────────────────▲───────────┘
               │ Ad Clicks              │ Server Conversion       │ Scheduled
               │ (wa.me or bridge)      │ (Contact / Lead)        │ Pull
               ▼                        │                         │
┌──────────────────────────────┐        │                         │
│   WhatsApp Inbound Message   │        │                         │
│   (Customer phone +          │        │                         │
│    [REF-TK-CID-AID] token)   │        │                         │
└──────────────┬───────────────┘        │                         │
               ▼ Webhook Payload        │                         │
┌───────────────────────────────────────┴─────────────────────────┴───────────┐
│                           I-LOCALE CRM BACKEND                              │
│                                                                             │
│  [Meta WhatsApp Webhook] ──► [BullMQ "messages" Queue]                      │
│                                       │                                     │
│                                       ▼                                     │
│                            [receiveMessageProcessor]                        │
│                                  │          │                               │
│     (Extract Attribution Token)  │          │ (Enqueue Conversion)          │
│                                  ▼          ▼                               │
│                         [Prisma / Postgres] [BullMQ "tiktok-events" Queue]  │
│                         - CustomerAttribution       │                       │
│                         - Customer / Chat           ▼                       │
│                                            [tiktok-events.worker.ts]        │
│                                            - E.164 Normalize + SHA-256      │
│                                            - POST /event/track/ ────────────┘
│                                                                             │
│  [BullMQ "tiktok-sync" Worker] ──► Pulls Spend/Clicks/CPA ──────────────────┘
│  [Socket.IO & REST API]        ──► Serves CRM Dashboard & Live Chat Badges  │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## B. Existing Project Analysis

Our inspection of the codebase confirms the exact architecture and integration points:

### 1. Framework & Runtime
* **Runtime**: Node.js (v18+) with native ES Modules (`"type": "module"` in [`package.json`](file:///c:/Users/program/Downloads/I-locale-Backend/package.json)).
* **Framework**: **Express.js v5.1.0** with modular route handlers under `src/api/`.
* **TypeScript Configuration**: Strict compilation rules (`noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true` in [`tsconfig.json`](file:///c:/Users/program/Downloads/I-locale-Backend/tsconfig.json)).

### 2. Database & Data Modeling
* **ORM**: Prisma ORM (`prisma: 6.16.3`, `@prisma/client: 7.9.0`), targeting PostgreSQL via [`prisma/schema.prisma`](file:///c:/Users/program/Downloads/I-locale-Backend/prisma/schema.prisma).
* **Client Singleton**: Generated in `generated/prisma` and imported from [`src/lib/prisma.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/lib/prisma.ts).
* **Relevant Models**:
  - `Customer`: Identified by a unique normalized phone number (`phone`).
  - `Chat`: Links a `Customer` to an assigned sales `User`.
  - `Message`: Stores incoming/outgoing messages with WhatsApp message ID (`waMessageId`), content, and media URLs.

### 3. Asynchronous Job Processing & Background Workers
* **Queue Engine**: **BullMQ (v5.65.1)** backed by **Redis (ioredis v5.8.2)** configured in [`src/lib/redis.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/lib/redis.ts) and [`src/queues/message.queue.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/queues/message.queue.ts).
* **Current Worker Processes**:
  - `src/workers/message.worker.ts` (`"messages"` queue): Concurrency 2; processes `receiveMessageProcessor` and `sendMessageProcessor`.
  - `src/workers/status.worker.ts` (`"status-update"` queue): Concurrency 5; handles delivery receipts.
  - `src/workers/brodcast.worker.ts` (`"broadcast"` queue): Concurrency 3; handles bulk outbound messages.
* **Worker Execution**: Managed in [`src/index.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/index.ts#L446) by directly importing the worker files on server start.

### 4. WhatsApp Ingestion & Normalization
* **Meta Webhook**: Mounted at `POST /api/webhook` in [`src/api/webhooks/webhook.routes.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/api/webhooks/webhook.routes.ts). Immediately enqueues incoming messages to BullMQ.
* **Phone Normalization**: [`src/utils/normalizePhone.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/utils/normalizePhone.ts) parses international numbers using `libphonenumber-js` and strips the leading `+`. **This format perfectly matches TikTok Events API's phone requirement before SHA-256 hashing.**
* **Message Ingestion**: [`src/workers/processors/receiveMessage.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/workers/processors/receiveMessage.ts) creates the customer, assigns the chat, and emits real-time updates via Socket.IO (`src/socket.ts`).

---

## C. Feasibility & Technical Reality Analysis

### 1. Events Manager vs. Developer Portal OAuth
| Capability | Custom Developer App (OAuth) | **TikTok Events Manager Setup (Our Plan)** |
|---|---|---|
| **Setup Time** | Days / Weeks (review, approvals) | **Under 5 minutes directly in Ads Manager** |
| **Authentication** | 3-legged OAuth (`auth_code` $\to$ token) | **Permanent Access Token generated in UI** |
| **Server-to-Server Events** | Supported | **Fully Supported via Events API 2.0** |
| **Real-Time Live Debugging** | Manual log inspection | **Built-in visual "Test Events" web tool** |
| **Operational Maintenance** | Token expiration/refresh handling | **Zero maintenance; token does not expire** |
| **Advertising Reporting** | Ingested via API | **Ingested via same permanent token OR viewed in Ads Manager** |

### 2. Solving the WhatsApp Attribution Gap
Because WhatsApp is a native app separate from TikTok, moving between them breaks standard browser referral headers. We implement two complementary strategies:

#### Strategy 1: Prefilled Message Tokens (Zero Infrastructure, Immediate Attribution)
In TikTok Ads Manager, configure the ad destination URL to use WhatsApp click-to-chat with dynamic URL macros:
```
https://wa.me/1234567890?text=Hello%20I-Locale%20[REF-TK-__CAMPAIGN_ID__-__AID__]
```
* When clicked, the customer's WhatsApp opens with this message prefilled.
* When sent, our webhook receives:
  `"Hello I-Locale [REF-TK-180123456-180987654]"`
* `receiveMessageProcessor` extracts Campaign ID (`180123456`) and Ad ID (`180987654`), linking the customer record with **100% deterministic attribution**.

#### Strategy 2: Fast-Redirect Bridge (Captures `ttclid` for High EMQ)
If higher Event Match Quality is desired:
* The ad destination points to a lightweight redirect endpoint:
  `https://crm.yourdomain.com/c/chat?ttclid=__CLICK_ID__&cid=__CAMPAIGN_ID__&aid=__AID__`
* The endpoint saves `ttclid` into Redis against a short 6-character code (e.g., `REF-A9X2`) and immediately 302-redirects to:
  `https://wa.me/1234567890?text=Hello%20[REF-A9X2]`
* When the customer sends the message, the CRM retrieves the original `ttclid`, client IP, and user-agent from Redis, providing maximum match quality to TikTok Events API.

---

## D. Recommended Technical Architecture

### Complete System Diagram

```mermaid
flowchart TD
    subgraph TikTok_Ads_Manager ["TikTok Ads Manager / Events Manager"]
        PIXEL["TikTok Web Pixel / Dataset<br/>(Pixel ID: CXXXXXXXX)"]
        TOKEN_GEN["Events API Access Token<br/>(Generated in Events Manager Settings)"]
        TEST_TOOL["Test Events Tool<br/>(Live Event Stream & EMQ)"]
        REPORT_API["Integrated Reporting v1.3<br/>/open_api/v1.3/report/integrated/get/"]
    end

    subgraph Meta_WhatsApp ["WhatsApp Ecosystem"]
        USER["Customer Mobile Device"]
        WA_CLOUD["Meta WhatsApp Cloud API v22.0"]
    end

    subgraph Backend ["I-Locale CRM Backend (Express 5 + Prisma)"]
        subgraph Webhook_Ingress ["Webhook & Inbound Routes"]
            WH_ROUTE["POST /api/webhook<br/>(src/api/webhooks/webhook.routes.ts)"]
            BRIDGE["GET /c/chat (Optional Bridge Redirect)"]
        end

        subgraph Queues_Workers ["BullMQ & Redis Layer"]
            Q_MSG["messages queue"]
            W_MSG["receiveMessageProcessor.ts<br/>(Token Regex Extractor)"]
            Q_EVENTS["tiktok-events queue"]
            W_EVENTS["tiktok-events.worker.ts<br/>(SHA-256 Hashing & Events API Dispatcher)"]
            Q_SYNC["tiktok-sync queue<br/>(Hourly Metrics Pull)"]
            W_SYNC["tiktok-sync.worker.ts"]
        end

        subgraph Storage ["PostgreSQL (Prisma)"]
            DB_CUST["Customer & Chat"]
            DB_ATTR["CustomerAttribution"]
            DB_EVENT["TikTokConversionEvent"]
            DB_METRIC["TikTokDailyMetric"]
        end

        subgraph Realtime_API ["Real-time & Dashboard API"]
            SOCK["Socket.IO (newMessage with TikTok Badge)"]
            DASH_API["GET /api/tiktok/dashboard"]
        end
    end

    %% Execution Flows
    USER -->|Clicks Ad with prefilled text| WA_CLOUD
    WA_CLOUD -->|Inbound Webhook| WH_ROUTE
    WH_ROUTE --> Q_MSG
    Q_MSG --> W_MSG

    W_MSG -->|Find/Create| DB_CUST
    W_MSG -->|Extract [REF-TK-CID-AID]| DB_ATTR
    W_MSG -->|Enqueue Conversion Event| Q_EVENTS

    Q_EVENTS --> W_EVENTS
    W_EVENTS -->|POST /open_api/v1.3/event/track/| PIXEL
    W_EVENTS -.->|Includes test_event_code| TEST_TOOL
    W_EVENTS -->|Log Dispatch Status| DB_EVENT

    W_SYNC -->|Query Spend & Clicks| REPORT_API
    W_SYNC -->|Upsert Daily Metrics| DB_METRIC

    DB_ATTR -.-> SOCK
    DB_METRIC -.-> DASH_API
```

---

## E. Database Changes (Prisma Schema)

We add clean, targeted tables to [`prisma/schema.prisma`](file:///c:/Users/program/Downloads/I-locale-Backend/prisma/schema.prisma) without touching existing relations:

```prisma
// ==========================================
// TIKTOK EVENTS & ATTRIBUTION MODELS
// ==========================================

enum AttributionType {
  DETERMINISTIC      // Extracted from verified prefilled ref code or ttclid bridge
  PROBABILISTIC       // Matched via time correlation
  MANUAL              // Tagged manually by sales rep in chat UI
  UNATTRIBUTED        // Organic direct contact
}

enum TikTokEventStatus {
  PENDING
  SENT
  FAILED
}

model CustomerAttribution {
  id              String           @id @default(uuid())
  customerId      String           @unique
  channel         String           @default("TIKTOK")
  attributionType AttributionType  @default(UNATTRIBUTED)

  // TikTok Tracking Identifiers
  ttclid          String?          // TikTok Click ID
  campaignId      String?
  adGroupId       String?
  adId            String?
  advertiserId    String?

  // Bridge / Tracking Metadata
  landingUrl      String?
  rawPrefilledMsg String?
  firstContactAt  DateTime         @default(now())
  updatedAt       DateTime         @updatedAt

  customer        Customer         @relation(fields: [customerId], references: [id], onDelete: Cascade)

  @@index([campaignId])
  @@index([attributionType])
  @@map("customer_attributions")
}

model TikTokConversionEvent {
  id              String             @id @default(uuid())
  customerId      String
  eventName       String             // "Contact", "SubmitForm", "CompleteRegistration"
  eventId         String             @unique // Deduplication UUID
  eventTime       DateTime           @default(now())
  status          TikTokEventStatus  @default(PENDING)
  payload         Json
  responseBody    Json?
  errorMessage    String?
  createdAt       DateTime           @default(now())

  @@index([status])
  @@index([customerId])
  @@map("tiktok_conversion_events")
}

model TikTokDailyMetric {
  id              String           @id @default(uuid())
  statDate        DateTime         @db.Date
  campaignId      String?
  campaignName    String?
  adId            String?
  adName          String?

  spend           Decimal          @default(0) @db.Decimal(12, 4)
  impressions     Int              @default(0)
  clicks          Int              @default(0)
  cpc             Decimal          @default(0) @db.Decimal(10, 4)
  cpm             Decimal          @default(0) @db.Decimal(10, 4)
  ctr             Decimal          @default(0) @db.Decimal(8, 4)
  conversions     Int              @default(0)

  createdAt       DateTime         @default(now())
  updatedAt       DateTime         @updatedAt

  @@unique([statDate, campaignId, adId], name: "unique_daily_ad_metric")
  @@index([statDate])
  @@map("tiktok_daily_metrics")
}
```

---

## F. API Integration Details

### 1. TikTok Events API 2.0 (Conversion Tracking)
* **Official Endpoint**: `POST https://business-api.tiktok.com/open_api/v1.3/event/track/`
* **Official Documentation**: [TikTok Events API Reference](https://business-api.tiktok.com/portal/docs)
* **Authentication**: Permanent Access Token passed in the header:
  `Access-Token: <TIKTOK_EVENTS_ACCESS_TOKEN>`
* **Content-Type**: `application/json`
* **Payload Structure**:
  ```json
  {
    "event_source": "web",
    "event_source_id": "YOUR_PIXEL_CODE",
    "test_event_code": "OPTIONAL_TEST_CODE_FROM_EVENTS_MANAGER",
    "data": [
      {
        "event": "Contact",
        "event_time": 1730648400,
        "event_id": "d3b07384-d113-494b-9c8e-49b010c3b000",
        "user": {
          "phone": "a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3",
          "ttclid": "E.C.P_abcdef123456"
        },
        "properties": {
          "currency": "USD",
          "value": 0.0,
          "content_name": "Inbound WhatsApp Lead"
        }
      }
    ]
  }
  ```
* **Required Hashing Rule**:
  - The phone number must be normalized in international format (without `+` or spaces, e.g. `966501234567`).
  - It must be hashed with **SHA-256 in lowercase hex format**.

---

### 2. TikTok Reporting API (Optional Ad Spend & Performance Sync)
* **Official Endpoint**: `GET https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/`
* **Authentication**: `Access-Token: <TIKTOK_EVENTS_ACCESS_TOKEN>`
* **Parameters**:
  - `advertiser_id`: Your TikTok Advertiser ID (found at the top of TikTok Ads Manager).
  - `report_type`: `"BASIC"`
  - `data_level`: `"AUCTION_AD"`
  - `dimensions`: `["stat_time_day", "campaign_id", "ad_id"]`
  - `metrics`: `["spend", "impressions", "clicks", "cpc", "cpm", "ctr", "conversion"]`
  - `start_date`: `"YYYY-MM-DD"`
  - `end_date`: `"YYYY-MM-DD"`
  - `page_size`: `1000`

---

## G. Step-by-Step Implementation Roadmap

```mermaid
gantt
    title TikTok Events Manager Integration Roadmap
    dateFormat  YYYY-MM-DD
    section Phase 1: Setup
    Create Pixel & Generate Token in Ads Manager :2026-11-04, 1d
    Configure .env & Environment Schema         :2026-11-05, 1d
    section Phase 2: DB & Core
    Prisma Schema Update & Migration            :2026-11-06, 1d
    Events API Service (SHA-256 Hashing)        :2026-11-07, 2d
    section Phase 3: Attribution
    WhatsApp Regex Extractor in receiveMessage   :2026-11-09, 2d
    BullMQ tiktok-events Queue & Worker         :2026-11-11, 2d
    section Phase 4: Testing & Sync
    Live Testing via Test Events Tool           :2026-11-13, 2d
    Reporting Sync Worker & CRM Dashboard       :2026-11-15, 3d
```

---

### Phase 1 – TikTok Events Manager Provisioning (Under 5 Minutes)

#### Exact Tasks
1. Log in to [TikTok Ads Manager](https://ads.tiktok.com/).
2. Navigate to **Tools** $\to$ **Events** (Events Manager).
3. Click **Connect Data Sources** $\to$ Select **Web** $\to$ Choose **Manual Setup** $\to$ Select **Events API**.
4. Name your pixel (e.g., `I-Locale CRM Pixel`).
5. In the pixel's **Settings** tab, scroll to **Events API** and click **"Generate Access Token"**.
6. Copy the **Pixel ID** (e.g., `C123456789`) and the **Access Token**.
7. Note your **Advertiser ID** from the top bar of Ads Manager.

#### Environment Configuration
Add to [`.env`](file:///c:/Users/program/Downloads/I-locale-Backend/.env) and [`.env.example`](file:///c:/Users/program/Downloads/I-locale-Backend/.env.example):
```env
# TikTok Events Manager
TIKTOK_EVENTS_ACCESS_TOKEN=your_generated_access_token_here
TIKTOK_PIXEL_ID=your_pixel_id_here
TIKTOK_ADVERTISER_ID=your_advertiser_id_here
TIKTOK_TEST_EVENT_CODE=
```
Update [`src/env.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/env.ts) to parse these fields via Zod:
```typescript
TIKTOK_EVENTS_ACCESS_TOKEN: z.string().optional(),
TIKTOK_PIXEL_ID: z.string().optional(),
TIKTOK_ADVERTISER_ID: z.string().optional(),
TIKTOK_TEST_EVENT_CODE: z.string().optional(),
```

---

### Phase 2 – Database Updates & Events API Service

#### Exact Tasks
1. Add the models (`CustomerAttribution`, `TikTokConversionEvent`, `TikTokDailyMetric`) to `prisma/schema.prisma`.
2. Push the schema to PostgreSQL:
   ```bash
   npx prisma db push
   npx prisma generate
   ```
3. Implement `src/services/tiktok/tiktok.events.ts`:
   - Crypto utility to hash phone numbers:
     ```typescript
     import crypto from "crypto";
     export function hashForTikTok(value: string): string {
       return crypto.createHash("sha256").update(value.trim().toLowerCase()).digest("hex");
     }
     ```
   - Axios client making `POST` requests to `https://business-api.tiktok.com/open_api/v1.3/event/track/`.

---

### Phase 3 – Inbound WhatsApp Attribution & Worker Dispatch

#### Exact Tasks
1. Modify [`src/workers/processors/receiveMessage.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/workers/processors/receiveMessage.ts):
   ```typescript
   // Check if incoming text contains a TikTok campaign attribution token
   const textBody = messages.text?.body || "";
   const tokenMatch = textBody.match(/\[REF-TK-(?<campaignId>\d+)-(?<adId>\d+)\]/i);

   if (tokenMatch?.groups) {
     const { campaignId, adId } = tokenMatch.groups;
     await prisma.customerAttribution.upsert({
       where: { customerId: customer.id },
       update: { campaignId, adId, attributionType: "DETERMINISTIC" },
       create: {
         customerId: customer.id,
         campaignId,
         adId,
         attributionType: "DETERMINISTIC",
         rawPrefilledMsg: textBody,
       },
     });

     // Enqueue conversion event to TikTok Events API
     await addTikTokEventJob({
       customerId: customer.id,
       phone: customizedPhone,
       eventName: "Contact",
       campaignId,
       adId,
     });
   }
   ```
2. Create BullMQ queue and worker:
   - Queue: `src/queues/tiktok-events.queue.ts`
   - Worker: `src/workers/tiktok-events.worker.ts`
   - Automatically attempts retries with exponential backoff on network failures.
3. Import `src/workers/tiktok-events.worker.ts` in [`src/index.ts`](file:///c:/Users/program/Downloads/I-locale-Backend/src/index.ts).

---

### Phase 4 – Verification with Events Manager "Test Events" Tool

#### Exact Tasks
1. Go to **TikTok Events Manager** $\to$ Your Pixel $\to$ **Test Events** tab.
2. Note the temporary `test_event_code` displayed (e.g., `TEST45612`).
3. Set `TIKTOK_TEST_EVENT_CODE=TEST45612` in `.env`.
4. Trigger a simulated WhatsApp message with `[REF-TK-123-456]`.
5. Observe the event appear live in the Events Manager web interface within 5 seconds, displaying:
   - Event: `Contact`
   - Match Keys: `Phone (Hashed)`
   - Status: `Success`
   - Event Match Quality: `Good / High`

---

### Phase 5 – Performance Reporting & CRM Dashboard

#### Exact Tasks
1. Create `src/workers/tiktok-sync.worker.ts`:
   - Runs a BullMQ repeatable job every 2 hours.
   - Calls `GET /open_api/v1.3/report/integrated/get/` to fetch daily spend and clicks.
   - Upserts records into `TikTokDailyMetric`.
2. Add API Endpoint `GET /api/tiktok/dashboard`:
   - Returns aggregated spend, clicks, impressions.
   - Returns total WhatsApp conversations attributed to TikTok.
   - Calculates **Real CPA**:
     $$\text{CPA} = \frac{\text{Total Spend}}{\text{Attributed WhatsApp Contacts}}$$
3. Enrich the live chat UI:
   - When sales agents view a conversation in the CRM, display a badge:
     `🏷️ TikTok Ad: Summer Campaign`

---

## H. Final Implementation Checklist

- [ ] **Step 1: Events Manager Setup**
  - [ ] Create Web Pixel / Dataset in TikTok Ads Manager.
  - [ ] Click "Generate Access Token" in Pixel Settings.
  - [ ] Add `TIKTOK_EVENTS_ACCESS_TOKEN`, `TIKTOK_PIXEL_ID`, and `TIKTOK_ADVERTISER_ID` to `.env`.
  - [ ] Update `src/env.ts` with Zod schema.

- [ ] **Step 2: Database Migration**
  - [ ] Add `CustomerAttribution`, `TikTokConversionEvent`, and `TikTokDailyMetric` to `prisma/schema.prisma`.
  - [ ] Run `npx prisma db push && npx prisma generate`.

- [ ] **Step 3: Core Service & Worker**
  - [ ] Create `src/services/tiktok/tiktok.events.ts` (SHA-256 phone hashing + Axios client).
  - [ ] Create `src/queues/tiktok-events.queue.ts` and `src/workers/tiktok-events.worker.ts`.
  - [ ] Register worker in `src/index.ts`.

- [ ] **Step 4: WhatsApp Attribution Hook**
  - [ ] Add `[REF-TK-<CID>-<AID>]` regex parsing to `src/workers/processors/receiveMessage.ts`.
  - [ ] Upsert `CustomerAttribution` and trigger conversion event job.

- [ ] **Step 5: Live Testing**
  - [ ] Copy `test_event_code` from Events Manager.
  - [ ] Send test WhatsApp message and verify live event stream in TikTok Events Manager.

- [ ] **Step 6: Reporting & Analytics**
  - [ ] Create `src/workers/tiktok-sync.worker.ts` for hourly spend sync.
  - [ ] Create `GET /api/tiktok/dashboard` endpoint returning spend, clicks, and CPA.
  - [ ] Display attribution badge on CRM chat screen.
