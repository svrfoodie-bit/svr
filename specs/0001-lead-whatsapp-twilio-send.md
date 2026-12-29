# Spec: Lead Manager — send WhatsApp campaigns via Twilio (Phase 1)

| | |
|---|---|
| **Ticket** | — (no tracker; proposed 2026-11-17) |
| **Project / service** | svr (SVR Cashew Management) |
| **Stack** | Node + Express 4 (CommonJS, raw SQL via mysql2) · React 18 + Vite · MySQL 8 prod / MariaDB local |
| **Rigor** | deep |
| **Status** | Approved |
| **Branch** | — |
| **Touches** | backend/src/services/notificationService.js, backend/src/services/leadWhatsApp.service.js, backend/src/models/LeadWhatsAppMessage.model.js, backend/src/models/LeadCampaign.model.js, backend/src/controllers/lead.controller.js, backend/src/routes/business.routes.js, backend/migrations/015_lead_whatsapp_twilio.sql, backend/create-tables.js, backend/package.json, backend/.env.example, backend/tests/, frontend/src/pages/LeadManager.jsx, frontend/src/services/leadService.js, docs/architecture/lead-manager.md, docs/architecture/exports-automation.md, docs/ARCHITECTURE.md, docs/PATTERNS.md, CLAUDE.md |
| **Author** | Satyanarayana |
| **Date** | 2026-11-17 |

## Revisions
| # | What changed | Why | Sections |
|---|--------------|-----|----------|
| 6 | **A run now also stops on setup errors** (wrong sender, bad or paused template, locked account) and after 5 identical failures in a row; the remaining rows are `deferred`. A 2xx without a readable body or SID is an **unknown outcome** (never resent). Saving an accepted message is retried, and the SID is logged if it can't be saved. Every run of whitespace in `{{1}}` becomes one space. `messages` lists failed and deferred rows first. The page polls every 10 s while any campaign holds the slot. | Code review of the implementation (7 findings: possible double send, one wrong setting using up the daily limit, lost SIDs, stuck buttons, rate-limit lockout, hidden failures). The human approved all 7 fixes and this update on 2026-12-29. | 4.1–4.4, 5 (AC5, AC10, AC11, AC17, AC18), 6 |
| 5 | §6 rewritten as one row per AC, each naming one primary test file. AC18/AC19 go in `backend/tests/manual/leadWhatsApp.sandbox-check.js`, a manual script (not run by Jest) that drives one real Sandbox send through the API and prints the browser checklist (the gate accepts only code files as tests). No behaviour or contract change. | The work-packet tool couldn't map ranged/"same" rows to files, and manual checks had no file for the `Implemented` gate. The human chose a committed checklist over adding a frontend test runner. | 6 |
| 4 | Upsert guard fixed (NULL `errorCode`, assignment order), with guard cases added to the DB suite. A job also starts when only old `accepted` rows need checking. Old `accepted` rows are always polled at least once. **Twilio 5xx and non-JSON `HTTP_5xx` responses count as unknown outcomes** (never resent). Retry order and rule clarifications. | Third spec review (1 blocker, 3 needs-work). 5xx classification follows the human's "never resend an unknown outcome" decision. | 4.1, 4.2, 4.3, 5 (AC10, AC14), 6 |
| 3 | **Unknown outcomes** (crash mid-send, timeout, network error after dispatch) are never resent by Send or Retry, and they block the phone like `accepted`. **Every attempt counts** toward the 24 h limit, via a new `lead_whatsapp_attempts` table that Retry can't overwrite. At run start: stale `queued` → `deferred`, old `accepted` rows are re-checked. Duplicate phones inside one batch are deduped. The lead's own row decides first. Upsert overwrites only `failed`/`deferred`/`skipped` and clears old Twilio fields. Status polling runs alongside sending; every Twilio status is mapped. `running` is per campaign, plus `activeCampaignId`. Race test runs against the real service. Fresh-DB check is `create-tables.js` then `migrate` on both engines. | Second spec review (1 blocker, 7 needs-work) plus 2 human decisions: count every attempt; no manual "release unknown" button | 4.1–4.3, 5 (AC6, 10, 12–14, 17), 6, 6.1, 7 |
| 2 | `accepted` state plus Twilio status check; dedupe by phone + Content SID; `sending` state; one run at a time; upsert/unique key; exact validation; locked `sentIds`; deleted mid-run; 429; `toNumber` `+91…`; idempotent 015; test seams; docs ripple | First spec review plus 3 human decisions | 2, 3, 4.1–4.5, 5, 6, 7 |
| 1 | Initial draft | — | — |

## 1. Problem / Goal
Lead Manager can only message leads by click-to-chat: one browser tab per lead, sent by hand
(`frontend/src/pages/LeadManager.jsx:879`, `:1011`). That doesn't scale past a few dozen leads, and
nothing records whether a message actually went out. Goal: send a campaign's leads an **approved WhatsApp
template** through the business's existing Twilio account, from the app, with a per-message log that
reflects what Twilio reports.

**Rigor: deep.** It spends money per message, calls a third-party API from a background job, introduces the
app's first role check, and a bad run can damage the shared WhatsApp sender's quality rating, which payment
reminders also rely on.

## 2. Scope
**In scope**
- A Twilio **Content Template** sender (`ContentSid` + `ContentVariables`) and a **message-status fetch** in `notificationService.js`.
- Lead templates gain an optional **Twilio Content SID**, plus an edit endpoint and `LeadTemplate.getById`.
- Admin-only **send** and **retry** for a campaign, run as an in-process background job: about 1 send/second, one run
  at a time across the app, a **rolling 24 h limit on attempts** (default 250), and a status check of each
  accepted message.
- `lead_whatsapp_messages` and `lead_whatsapp_attempts` tables (migration 015), and a progress endpoint the page polls.
- When a message is confirmed `sent`: `leads.waSent = 1`, `New → Contacted`, and the lead is added to the campaign's `sentIds`.
- WhatsApp tab UI: Content SID on templates; a "Send via Twilio" flow (pick template, fill `{{2}}…`, preview,
  confirm, live progress, results, retry). Click-to-chat stays as it is.

**Non-goals**
- Twilio **status-callback webhook**, **incoming-reply webhook**, auto-status from replies, **STOP opt-out** (Phase 2/3).
- Creating or approving Content Templates from the app (done in Twilio's Content Template Builder).
- Templates where `{{1}}` is anything other than the lead's name.
- A manual "release unknown outcome" action.
- Fixing payment reminders' free-form `Body` sending (`backend/src/services/notificationService.js:24`), or counting them against the lead limit.
- Protecting `POST /automation/settings` (any user can change the Twilio credentials today). See §7.
- Free-form, media or SMS messages. Resuming a run automatically after a server restart.

## 3. Current behavior
- **Twilio:** `NotificationService.sendWhatsApp` posts free-form `Body` (`backend/src/services/notificationService.js:16-34`).
  Credentials come from `automation_settings` keys `twilio_account_sid`, `twilio_auth_token`, `twilio_whatsapp_from`
  (`backend/src/models/AutomationSettings.model.js:28-30`, seeded by `backend/migrations/005_baseline_tables.sql:191`;
  default sender is the sandbox `whatsapp:+14155238886`). The token is masked on read (`backend/src/controllers/automation.controller.js:18`).
- **Templates:** `lead_templates(id, name, content, createdAt, createdBy)` (`backend/create-tables.js:352`);
  create and delete only (`backend/src/routes/business.routes.js:270-272`); `getAll` adds a `message` alias (`backend/src/models/LeadCampaign.model.js:78`).
- **Campaigns:** `contactIds` and `sentIds` are stored as TEXT JSON (`backend/src/models/LeadCampaign.model.js:6`). `markSent` reads and then writes with no lock
  (`backend/src/models/LeadCampaign.model.js:45`). Any user can delete a campaign.
  Both tables exist only through `create-tables.js`; no migration creates them.
- **Leads:** hard-deleted (`backend/src/models/Lead.model.js:127`, `clearAll` `:148`). A blank name is stored as `'Unknown'` (`:27`, `:242`).
  `normalizedPhone` is usually `91XXXXXXXXXX` but may be NULL on older rows, or whatever the client sent on import (`:226`).
  `Converted` is reserved for conversion (`backend/src/controllers/lead.controller.js:12-17`).
- **Auth:** JWT `req.user = { id, username, role }`, with roles `Admin | Manager | User` (`backend/create-tables.js:15`).
  `authorize(...roles)` (`backend/src/middleware/auth.js:29`) is imported (`backend/src/routes/business.routes.js:19`) but never used.
  The role is baked into the 7-day token. No route edits roles, and no Admin is seeded.
- **UI:** the axios timeout is 10 s (`frontend/src/services/api.js:13`).

## 4. Proposed change

### 4.1 API / interface contract
All routes are under `/api/v1` and use `authenticate`. Errors use `{ success: false, message }` (no `errors` array).

| Method | Path | Auth | Request | Success |
|---|---|---|---|---|
| POST | `/lead-templates` *(changed)* | any | `+ twilioContentSid?` | 201 as today |
| PUT | `/lead-templates/:id` *(new)* | any | `{ name?, content?, twilioContentSid? }` | 200 `{ data: template }` (including the `message` alias) |
| GET | `/lead-templates` *(changed)* | any | — | rows add `twilioContentSid` |
| POST | `/lead-campaigns/:id/twilio-send` *(new)* | **Admin** | `{ templateId, variables? }` | **202** `{ data: Summary }` |
| POST | `/lead-campaigns/:id/twilio-retry` *(new)* | **Admin** | `{}` | **202** `{ data: Summary }` |
| GET | `/lead-campaigns/:id/twilio-messages` *(new)* | any | — | 200 `{ data: Progress }` |

`Summary = { queued, skipped: { noPhone, alreadySent, leadMissing }, deferred, running, activeCampaignId, limit, usedLast24h }`.
`Progress = { running, activeCampaignId, counts: { queued, sending, accepted, sent, failed, skipped, deferred }, limit, usedLast24h, messages: [...] }`.
- **`running`:** a run for **this** campaign is active (sending or status-checking). **`activeCampaignId`:** the campaign holding the global slot, or `null`.
- **`messages`:** at most 1000 rows: `failed` first (retryable before unknown-outcome), then `deferred`, then the rest, newest first within each group. Totals come from `counts`. Each is `{ id, leadId, leadName, toNumber, status, twilioStatus, errorCode, errorMessage, twilioSid, sentAt, createdAt }`.
  `toNumber` is `+91XXXXXXXXXX`; `leadName` is `null` if the lead was deleted.

**Template validation (POST/PUT):** `twilioContentSid` must match `^HX[0-9a-fA-F]{32}$`, otherwise
400 `Twilio Content SID must look like HX followed by 32 hex characters`. `null` or `''` is stored as NULL (POST)
or clears it (PUT). PUT: an empty `name` gives 400 `Template name is required`; an unknown id gives 404 `Template not found`.

**Send: checks in order, first failure wins (nothing is written on any error):**
1. 404 `Campaign not found` · 2. 404 `Template not found` · 3. 400 `This template has no Twilio Content SID`
4. 400 on `variables` (below) · 5. 400 `Twilio is not configured` (Account SID, Auth Token or WhatsApp From is empty)
6. 409 `A WhatsApp send is already running`. **One run at a time across the whole app.** Right after check 5,
   the slot is checked and reserved with no `await` in between. If enqueue throws or queues nothing, the slot is
   released immediately; otherwise it's released in the job's `finally`.

**`variables` rules:** omitted means `{}`. It must be a plain object, otherwise 400 `variables must be an object`. Keys are
canonical integer strings ≥ 2 (`/^[2-9]$|^[1-9]\d+$/`; `"1"` gives 400 `{{1}} is always the lead name`, and other
malformed keys give 400 `{{n}} is not in this template`). Every `{{n}}` with n ≥ 2 that appears in the template's
`content` must be supplied (400 `Missing value for {{n}}`). No key may be absent from `content`
(400 `{{n}} is not in this template`). Each value is a string of 1–200 characters with no newline or tab and
no run of 5 or more spaces (400 `Value for {{n}} is invalid`).

**Run start (inside the slot, before enqueue, applies to all campaigns):**
- (a) Every `queued` row becomes `deferred` with `Interrupted before send` (it was never attempted, so it's safe to retry).
- (b) Every `sending` row becomes `failed` with `UNKNOWN_OUTCOME` `Interrupted — check the Twilio console`.
- (c) Every `accepted` row with a `twilioSid` joins this run's status-check list (§4.3).

**Enqueue (one multi-row upsert):**
1. **Leads:** the campaign's `contactIds`. A missing lead counts as `skipped.leadMissing` (no row written).
2. **Own row first:** if the lead's `(campaignId, leadId, contentSid)` row is `sending`, `accepted` or `sent`, or is
   `failed` with an **unknown-outcome code**, it counts as `alreadySent` and is left untouched. Such rows are
   **excluded from the INSERT values**, so they never depend on the upsert guard.
3. **Phone:** `normalizedPhone`, else `normalisePhone(phone)` (`backend/src/models/Lead.model.js:7`). It must match
   `^91[6-9]\d{9}$`, stored as `+` plus that number. Otherwise the row is `skipped` with `No valid phone` (`skipped.noPhone`).
4. **`{{1}}`:** the lead's name, trimmed, with every run of whitespace collapsed to one space. Blank or `Unknown` becomes `there`.
5. **No repeat (by phone):** the number is "already sent" if **any** row in any campaign with the same `toNumber`
   + `contentSid` is `accepted` or `sent`, or is `failed` with an unknown-outcome code, **or** if an earlier lead
   in this same batch (lowest lead id wins) has the same number. Then the row is written or updated as `skipped`
   with `Already sent`, counted in `skipped.alreadySent`. (If the lower-id lead is then deferred by the limit, the
   higher-id duplicate stays `skipped`. That's accepted: Retry ignores `skipped`, and the number is still reached through the lower-id lead.)
6. **Limit:** `limit` comes from `lead_whatsapp_daily_limit` (an integer ≥ 0; `0` pauses sending; anything invalid falls back to 250).
   `usedLast24h = COUNT(*) FROM lead_whatsapp_attempts WHERE attemptedAt >= NOW() - INTERVAL 24 HOUR`, computed in SQL and
   counting every attempt, including ones that later failed, plus retries. Up to `limit − usedLast24h` rows become `queued`;
   the rest become `deferred` with `Daily limit reached`.
7. **Upsert:** `INSERT … ON DUPLICATE KEY UPDATE col = IF(<guard>, VALUES(col), col), …`, where
   `<guard>` = `status IN ('failed','deferred','skipped') AND COALESCE(errorCode, '') NOT IN (<unknown codes>)`.
   - `deferred` and `skipped` rows normally have a NULL `errorCode`, hence the `COALESCE`.
   - Both engines apply assignments left to right, and later ones see new values. So **`errorCode` and `status` are
     assigned last** (`errorCode`, then `status`). Every other column is evaluated against the old row.
   - The `VALUES()` form works on MariaDB and MySQL 8 (MySQL only warns that it's deprecated). The `AS new` alias form is not allowed, because MariaDB doesn't support it.
   - A row that's re-evaluated clears `twilioSid`, `twilioStatus`, `errorCode`, `errorMessage` and `sentAt`.
8. **Whether a job starts:** it starts, and keeps the slot, if this enqueue queued at least one row **or** the
   run-start status-check list (c) is not empty. Otherwise the slot is released at once.
   - The response is 202 either way.
   - `running` is true only when this campaign has rows queued or `accepted` in the run. A job that only
     status-checks old rows shows `running: false` for every campaign, with `activeCampaignId` set to the requesting campaign.

**Unknown-outcome codes:** `UNKNOWN_OUTCOME`, `TIMEOUT`, `NETWORK_AFTER_DISPATCH`, and any **HTTP 5xx** from the send call,
stored as `HTTP_5xx` (`HTTP_500`, `HTTP_502`…) whether or not the body carried a Twilio code. Also any **2xx whose body can't be read** (`HTTP_2xx`) or has no `sid` (`UNKNOWN_OUTCOME`), because Twilio may have sent it. A row with one of these codes is never
re-evaluated by Send or Retry, and it blocks its phone + SID.

**Retry:** checks 1, 5 and 6 apply (404 / 400 / 409), then run start (a)–(c), then it takes this campaign's `failed` rows
(unknown-outcome codes excluded) and `deferred` rows, including those just deferred by run-start (a).
- It reuses each row's stored `contentSid` and `contentVariables`.
- Rule 1 means "the lead named by the row". A row whose lead is gone becomes `skipped` / `Lead deleted`.
- Then rules 2–8 apply.

With nothing to retry, the response is 202 with zeros, but a job still starts if (c) found old `accepted` rows.

**Library (notificationService.js):**
- `sendWhatsAppTemplate(to, contentSid, variables, cfg) → { sid, status }`. `to` is `+91…`, prefixed to `whatsapp:` inside.
  Uses form fields `From`, `To`, `ContentSid`, and `ContentVariables` (a JSON string).
- `getMessageStatus(sid, cfg) → { status, errorCode, errorMessage }` via `GET …/Messages/{sid}.json`.
- Both use a 15 s `AbortController` timeout. Errors throw with `.code`:
  - the Twilio code for a 4xx;
  - `HTTP_<status>` for any 5xx, or when the body isn't JSON;
  - `TIMEOUT`;
  - `NETWORK_BEFORE_DISPATCH` (DNS or connection refused, so nothing was sent) or `NETWORK_AFTER_DISPATCH` (anything else).

  Errors also carry `.httpStatus`. The auth header and token are never logged.

### 4.2 Data / state model
**Migration `backend/migrations/015_lead_whatsapp_twilio.sql`.** It's idempotent, so it applies cleanly after `create-tables.js` (`ADD COLUMN IF NOT EXISTS` is translated by `backend/src/utils/schemaHelpers.js:93`).
```
ALTER TABLE lead_templates ADD COLUMN IF NOT EXISTS twilioContentSid VARCHAR(34) NULL DEFAULT NULL;
CREATE TABLE IF NOT EXISTS lead_whatsapp_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  leadId INT NOT NULL, campaignId INT NOT NULL, templateId INT NULL,
  contentSid VARCHAR(34) NOT NULL, contentVariables TEXT NULL, toNumber VARCHAR(16) NULL,
  status ENUM('queued','sending','accepted','sent','failed','skipped','deferred') NOT NULL DEFAULT 'queued',
  twilioStatus VARCHAR(20) NULL, errorCode VARCHAR(30) NULL, errorMessage VARCHAR(500) NULL,
  twilioSid VARCHAR(34) NULL, createdBy INT NULL,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sentAt TIMESTAMP NULL DEFAULT NULL,
  UNIQUE KEY uq_lwm_campaign_lead_sid (campaignId, leadId, contentSid),
  KEY idx_lwm_to_sid (toNumber, contentSid),
  KEY idx_lwm_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS lead_whatsapp_attempts (
  id INT AUTO_INCREMENT PRIMARY KEY, messageId INT NOT NULL,
  attemptedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_lwa_attempted (attemptedAt)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO automation_settings (settingKey, settingValue) VALUES ('lead_whatsapp_daily_limit', '250');
```
- `backend/create-tables.js` gets the column and **both tables copied verbatim**, keys and indexes included. Migration 015's
  `IF NOT EXISTS` would silently hide any drift between the two. `AutomationSettings.createTable` is never called, so the
  migration is the only seed for the setting.
- `errorMessage` is truncated to 500 characters in code. There are no FKs, because the log must survive hard deletes of leads and campaigns.

**Status lifecycle:** `queued → sending → accepted → sent | failed`. A row can also be `skipped` or `deferred` at enqueue,
or `deferred` when the run stops on the limit, a 429, a setup error or repeated failures (§4.3).

| Moment | Write |
|---|---|
| Before the Twilio call | **one transaction:** row `sending`; insert into `lead_whatsapp_attempts` |
| Twilio 2xx | `accepted` + `twilioSid` + `twilioStatus` + `sentAt = NOW()` (single autocommit statement) |
| Status `sent`, `delivered`, `read` or `partially_delivered`, or nothing final when the 5-min check window ends (counted from acceptance for this run's rows; from the **first poll** for old rows found at run start, which are always polled at least once) | **one transaction:** row `sent` (+ `twilioStatus`); `leads.waSent = 1`; `status = 'Contacted' WHERE status = 'New'`; `sentIds` updated via `SELECT … FOR UPDATE`. If the lead or campaign is gone, the row is still committed as `sent` and the missing parts update 0 rows. |
| Status `failed`, `undelivered` or `canceled` | `failed` + Twilio `error_code`/`error_message`. No lead changes, and the row is retryable. |
| Any other status (`queued`, `accepted`, `scheduled`, `sending`) | Keep polling |
| Twilio rejects synchronously (4xx with a code, or `NETWORK_BEFORE_DISPATCH`) | `failed` + code. Retryable. |
| `TIMEOUT`, `NETWORK_AFTER_DISPATCH`, any 5xx (`HTTP_5xx`), or a 2xx with no readable body or SID | `failed` + code. **Unknown outcome:** never resent, blocks the phone. |
| Leaves `sending` without a SID (401/429 stop) | `sentAt` stays NULL |

`LeadCampaign.markSent` (click-to-chat) switches to the same locked read-and-write, so the two paths can't overwrite each other's `sentIds`.

**Client state:** WhatsApp tab local state for the send modal and a `progress` object polled from GET every 10 s while
any campaign holds the slot (`activeCampaignId` is set), stopping when it's free or the tab unmounts. If another campaign holds the slot, the page shows
"Another campaign is sending" and disables Send. Admin check: `useAuthStore().user?.role === 'Admin'`.

### 4.3 Events / side-effects
`backend/src/services/leadWhatsApp.service.js` holds one module-level run slot `{ campaignId }`. A run is:
1. **Run start** as in §4.1, then enqueue.
2. **Send loop:** each `queued` row **created or re-queued by this enqueue**, oldest first, with `LEAD_WA_SEND_INTERVAL_MS` (default 1000) between sends:
   - Re-check the limit before each send; if it's reached, the remaining rows become `deferred`.
   - If the lead was deleted, the row becomes `skipped` with `Lead deleted`.
   - If the campaign was deleted, the remaining rows become `skipped` with `Campaign deleted` and the loop ends.
3. **Stop conditions:**
   - Twilio **401 / 20003**: this row and the remaining `queued` rows become `failed` with the auth error (retryable once credentials are fixed).
   - **429 / 20429:** this row and the remaining rows become `deferred` with `Twilio rate limit`.
   - **Setup errors** (every lead would fail the same way): this row becomes `failed` with its code, and the remaining rows
     become `deferred` with `Stopped after Twilio error <code>`. Codes: `20005`, `63038` (account inactive, daily cap); `21212`, `21603`, `21606`, `21660`,
     `21910`, `63007` (sender); `21654`, `21655`, `63027`, `63028`, `63040`, `63041`, `63042` (template); `63020`, `63051`, `63112`
     (WhatsApp account). This also applies when a status check reports the code for a row sent in **this** run.
   - **5 identical failures in a row** with any other code, unknown outcomes included: same handling. Errors about one recipient
     (`21211`, `21610`, `21614`, `63003`, `63024`, `63032`, `63033`, `63049`) never count, and a success resets the count.

   Status checks continue either way.
4. **Status check, running concurrently with the send loop:**
   - This run's `accepted` rows are polled `LEAD_WA_STATUS_DELAY_MS` (30 s) after `sentAt`, then every 30 s.
     Old rows from run start (c) are polled right away, then every 30 s.
   - A row resolves per §4.2. If it's still not final when `LEAD_WA_STATUS_TIMEOUT_MS` (5 min) runs out, counted from
     acceptance, or from the first poll for old rows, it resolves as unconfirmed `sent`.
     An old row is never resolved without at least one poll.
   - A failed status GET is retried at the next interval. Status checks don't count toward the send rate or the limit.
   - Saving an accepted message (`accepted` + SID) is tried 3 times. If it still fails, the row id and SID are logged, the row stays
     `sending` (the next run marks it `UNKNOWN_OUTCOME`), and the remaining rows are `deferred`. The send itself is never repeated.
5. **End:** when the send loop is done and no `accepted` row remains in the run, the slot is released in `finally`.
   The service exports `waitForIdle()` for tests.

The job runs in-process and assumes **one backend instance** (true on Render today).

### 4.4 External / cross-service / integration calls
| Call | Contract assumed | Failure behaviour |
|---|---|---|
| `POST https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages.json` (form fields `From`, `To`, `ContentSid`, `ContentVariables`; HTTP Basic auth) | 201 with `sid` and `status`; error bodies carry `code` and `message` | 15 s timeout, never auto-retried. Timeout and post-dispatch network errors count as unknown outcome (§4.1). 401, 429, setup errors and 5 identical failures in a row stop the send loop. |
| `GET …/Messages/{sid}.json` | `status` and `error_code`/`error_message` | Safe to repeat; mapped per §4.2 |

The sender is `twilio_whatsapp_from`, the **same number as payment reminders**. Node 18 or later is required for `fetch`;
add `"engines": { "node": ">=18" }` to `backend/package.json`.

### 4.5 Config / feature flags / env
- `automation_settings.lead_whatsapp_daily_limit` (default `250`; `0` pauses sending). It isn't editable in the UI in this phase.
- Env (optional; add to `backend/.env.example`): `LEAD_WA_SEND_INTERVAL_MS` (1000), `LEAD_WA_STATUS_DELAY_MS` (30000), `LEAD_WA_STATUS_TIMEOUT_MS` (300000).
- No feature flag. Without Twilio settings, send and retry return 400.

## 5. Acceptance criteria
- [ ] **AC1** — Given a template, when it's created or edited with `twilioContentSid` = `HX` + 32 hex, then it's saved and returned by GET and PUT (with the `message` alias); any other non-empty value gives 400 and nothing is saved; `null`/`''` is stored as NULL or clears it; PUT on an unknown id gives 404.
- [ ] **AC2** — Given a Manager or User token, when they POST `twilio-send` or `twilio-retry`, then 403 and nothing is written; an Admin token gets 202.
- [ ] **AC3** — Given any of Account SID, Auth Token or WhatsApp From is empty, when an Admin sends, then 400 `Twilio is not configured` and nothing is written. Given a template without a SID, then 400 `This template has no Twilio Content SID`.
- [ ] **AC4** — Given a template with content `Hello {{1}}, W240 at {{2}}`, when the request is sent with `variables` of `{"1":"x"}`, of `{}`, of `{"2":"a\nb"}`, of `{"02":"x"}`, or of `{"2":"ok","3":"y"}`, then each gives the matching 400 from §4.1 and nothing is written.
- [ ] **AC5** — Given a campaign with lead A (`9876543210`, name `Unknown`), lead B (phone NULL), lead C (`12345`) and a deleted lead id, when an Admin sends with `{"2":"₹850/kg"}`, then 202 reports `queued:1, skipped:{noPhone:2, leadMissing:1}`, and Twilio receives `To=whatsapp:+919876543210`, `ContentSid=HX…`, `ContentVariables={"1":"there","2":"₹850/kg"}`. A name with a long run of spaces is sent with single spaces.
- [ ] **AC6** — Given phone `+919876543210` has an `accepted` or `sent` row for SID X in campaign P, when campaign Q (a different lead record with the same phone) is sent with SID X, then that lead is `skipped` / `Already sent` and Twilio isn't called. A plain `failed` row (e.g. 21211) does not block. Given two leads **in the same campaign** share a phone, only the lower lead id is queued.
- [ ] **AC7** — Given Send is pressed again on a finished campaign with a `failed` (21211) row and a `sent` row, then the `failed` row is re-evaluated in place (with old Twilio fields cleared), the `sent` row is untouched, there's still one row per `(campaign, lead, SID)`, and Twilio gets at most one new request per lead.
- [ ] **AC8** — Given Twilio accepts the message and the status check returns `delivered`, then the row is `sent`; the lead has `waSent = 1`; a lead at `New` becomes `Contacted` while one at `Interested` stays put; the lead id is added to `sentIds` using `SELECT … FOR UPDATE`.
- [ ] **AC9** — Given Twilio accepts the message but the status check returns `undelivered` with code 63016, then the row is `failed` with `63016`, the lead's `waSent` and status are unchanged, the phone isn't blocked, and Retry re-queues it.
- [ ] **AC10** — Given Twilio rejects synchronously (400, code 21211), then the row is `failed`, it's retryable, and the run continues. Given the request times out, or Twilio answers 502 with a non-JSON body, or 201 with an unreadable body, then the row is `failed` with `TIMEOUT`, `HTTP_502` or `HTTP_201`, the run continues, and neither Send nor Retry ever resends that phone + SID.
- [ ] **AC11** — Given Twilio answers 401/20003 on the first of 3 rows, then all 3 rows are `failed` with the auth error and Twilio receives exactly 1 send request. Given 429/20429, the current and remaining rows become `deferred` with `Twilio rate limit`. Given a setup error (e.g. 21655 or 63007) on the first row, then that row is `failed`, the rest are `deferred`, and only 1 attempt is used. Given 5 identical failures in a row, the rest are `deferred`; repeated 21211 never stops the run.
- [ ] **AC12** — Given `lead_whatsapp_daily_limit = 3` and attempts at −1 h (that row later `failed` 63016), −2 h (`sent`) and −25 h, when 3 sendable leads are sent, then `usedLast24h = 2`, 202 reports `queued:1, deferred:2`, and exactly 1 Twilio send happens. With the limit at `0`, everything is deferred.
- [ ] **AC13** — Given campaign X has a run with `queued > 0` in progress, when an Admin sends or retries X or any other campaign, then 409 `A WhatsApp send is already running`; two simultaneous POSTs yield exactly one 202 and one 409. GET on another campaign during the run returns `running:false, activeCampaignId:X`.
- [ ] **AC14** — Given a row left `sending` and another left `queued` (simulated crash), when the next run starts, then the `sending` row becomes `failed` / `UNKNOWN_OUTCOME` and is never resent, even by pressing Send again; the `queued` row becomes `deferred` / `Interrupted before send` and Retry can send it. Given an old `accepted` row with a SID (accepted 2 hours ago) and a Retry with nothing to retry, then a job still starts, Twilio receives a status GET for that SID, and the row resolves to the polled status (e.g. `undelivered` → `failed`), not to `sent` by timeout.
- [ ] **AC15** — Given campaign X has `failed` (21211), `failed` (`TIMEOUT`) and `deferred` rows, when an Admin retries, then only the 21211 and deferred rows are re-queued, with their stored SID and variables, under all enqueue rules; `sent`, `skipped` and unknown-outcome rows are untouched.
- [ ] **AC16** — Given a campaign is deleted, or one of its leads is deleted, mid-run, then the affected unsent rows become `skipped` (`Campaign deleted` / `Lead deleted`) and nothing is sent for them. An `accepted` row confirmed after the deletion is still committed as `sent`.
- [ ] **AC17** — Given a campaign with sends, when any user GETs `twilio-messages`, then `counts` match the rows, `running` and `activeCampaignId` reflect the slot, `limit` and `usedLast24h` are reported, and a deleted lead's row shows `leadName: null`. In a campaign with more than 1000 rows, failed and deferred rows are still returned.
- [ ] **AC18** — Given the WhatsApp tab as an Admin, when they choose "Send via Twilio" on a campaign, then:
  - only templates with a SID are listed;
  - one input appears per `{{n}}` (n ≥ 2) in the template text;
  - a preview labelled "Preview (your saved text; Twilio sends the approved version)" shows the first sendable lead;
  - after confirming, a progress panel updates until `running` is false, then lists failed and deferred rows with reasons and a "Retry" button.

  A Manager or User doesn't see the Send or Retry buttons, and while another campaign is sending, Send is disabled with a note and becomes available again within about 10 s of that run ending, without reopening the campaign.
- [ ] **AC19** — Given the click-to-chat flow, it behaves exactly as before.

## 6. Test plan
**Seams:**
- `jest.mock` the database (`promisePool.query` plus `getConnection` returning a connection mock with `beginTransaction/query/commit/rollback/release`) and the logger.
- Stub `global.fetch`. Set `process.env.JWT_SECRET` before signing tokens. `LEAD_WA_*` env vars are set to `0` or small values.
- **Route tests** mount `express.json()`, the real `business.routes` and `errorHandler` with supertest. They mock the
  new **model** layer, but use the **real service** where the slot matters (AC13), and assert status codes, envelope and roles.
- **Service unit tests** assert SQL text and parameters.
- An **opt-in real-DB suite** (`RUN_DB_TESTS=1`) creates and drops a throwaway local database, builds it with
  `create-tables.js` + migrations, and proves the SQL semantics: 24 h window, upsert guard, cross-campaign dedupe,
  progress join, and `FOR UPDATE` on `sentIds` under concurrent `markSent`.

| AC | Type | Test |
|----|------|------|
| AC1 | functional (supertest) | `backend/tests/leadWhatsApp.routes.test.js` — template SID create/edit/clear, 404 |
| AC2 | functional (supertest) | `backend/tests/leadWhatsApp.routes.test.js` — send/retry 403 for Manager and User, 202 for Admin |
| AC3 | functional (supertest) | `backend/tests/leadWhatsApp.routes.test.js` — Twilio not configured, template without SID |
| AC4 | functional (supertest) | `backend/tests/leadWhatsApp.routes.test.js` — each invalid variables case gives its 400 |
| AC5 | unit | `backend/tests/leadWhatsApp.service.test.js` — enqueue phones, names, missing lead; Twilio form body and codes also in notificationService.template.test.js |
| AC6 | unit + db | `backend/tests/leadWhatsApp.service.test.js` — phone dedupe across campaigns and within a batch; cross-campaign query also in db/leadWhatsApp.db.test.js |
| AC7 | db + unit | `backend/tests/db/leadWhatsApp.db.test.js` — upsert guard: deferred and skipped rows with NULL errorCode re-queued; sent and TIMEOUT rows byte-identical; service-level re-evaluation in leadWhatsApp.service.test.js |
| AC8 | unit + db | `backend/tests/leadWhatsApp.service.test.js` — confirm transaction, New to Contacted only, FOR UPDATE on sentIds; concurrent markSent keeps both ids in db/leadWhatsApp.db.test.js |
| AC9 | unit | `backend/tests/leadWhatsApp.service.test.js` — async undelivered 63016 becomes failed and retryable |
| AC10 | unit | `backend/tests/notificationService.template.test.js` — sync 21211, TIMEOUT, HTTP_502 codes; run behaviour (continue, never resend) in leadWhatsApp.service.test.js |
| AC11 | unit | `backend/tests/leadWhatsApp.service.test.js` — 401/20003 stops after 1 request; 429 defers the rest; setup errors and 5 identical failures stop the run; 21211 doesn't |
| AC12 | db + unit | `backend/tests/db/leadWhatsApp.db.test.js` — attempts window with -1 h, -2 h, -25 h rows; limit maths and limit 0 in leadWhatsApp.service.test.js |
| AC13 | functional (real service) | `backend/tests/leadWhatsApp.routes.test.js` — concurrent POSTs with queued > 0, fetch held open on a deferred promise; GET on another campaign |
| AC14 | unit | `backend/tests/leadWhatsApp.service.test.js` — run-start sweep of sending/queued rows; old accepted row gets a status GET |
| AC15 | unit | `backend/tests/leadWhatsApp.service.test.js` — retry selects 21211 and deferred rows only |
| AC16 | unit | `backend/tests/leadWhatsApp.service.test.js` — campaign or lead deleted mid-run |
| AC17 | db + functional | `backend/tests/db/leadWhatsApp.db.test.js` — counts and leadName null; response shape in leadWhatsApp.routes.test.js |
| AC18 | manual (Sandbox) | `backend/tests/manual/leadWhatsApp.sandbox-check.js` — Admin vs User; template with/without SID; inputs; preview label; progress; failed + retry; another campaign sending |
| AC19 | manual (Sandbox) | `backend/tests/manual/leadWhatsApp.sandbox-check.js` — click-to-chat unchanged |

### 6.1 Final acceptance (gate before `Verified`)
- `cd backend && npm test`, and `RUN_DB_TESTS=1 npm test` against local MariaDB, all green · `cd frontend && npm run lint && npm run build`.
- Fresh DB on **both** MariaDB and a throwaway MySQL 8: `node create-tables.js` then `npm run migrate` is clean (015 included), and re-running `migrate` is a no-op.
- Live check against the **Twilio Sandbox** with an Admin login: a 2-lead campaign (your joined phone plus a no-phone lead) gives 1 `sent` and 1 `skipped`, and the message arrives.
  - Precondition: confirm the Sandbox accepts your `ContentSid`. If it doesn't, run this one check against the approved production sender to your own phone.

## 7. Rollout & risks
- **Order:**
  1. Merge to `develop`, then `main`; Render runs migration 015.
  2. Run `UPDATE users SET role = 'Admin' WHERE username = '<you>'` in production, then log out and in again (the role lives in the token).
  3. Approve the Content Template and paste its SID into the lead template.
  4. Send a first campaign of 20 leads or fewer.
- **Backward compatible:** additive column and tables; existing endpoints keep their shapes; click-to-chat is unchanged except for the locked `markSent`.
- **Shared sender rating:** marketing sends can lower the rating that payment reminders depend on. Mitigations: an attempt-based limit, no-repeat by phone, small first runs. Phase 3 adds opt-out.
- **Cost:** `accepted` messages are billed. Unknown outcomes are never resent, so the app can't double-charge. The trade-off is that a timed-out message that never arrived can't be resent from the app, and has to be checked in the Twilio console.
- **Single instance:** the in-memory run slot assumes one backend process. Revisit before scaling.
- **Security:**
  - Any logged-in user can still change Twilio settings via `POST /automation/settings` (`backend/src/routes/business.routes.js:369`), which undercuts Admin-only sending. Recommend protecting it next.
  - `GET twilio-messages` shows phone numbers to any user, the same visibility leads have today.
- **Docs to update on build:** `docs/architecture/lead-manager.md` (currently says no outbound messaging), `docs/architecture/exports-automation.md` (shared sender, new functions, new setting), the contract index in `docs/ARCHITECTURE.md`, and the "authorize unused" and "don't conflate WhatsApp integrations" lines in `docs/PATTERNS.md` and `CLAUDE.md`.
- **Rollback:** revert the deploy. Migration 015 is additive and can stay; leftover rows are inert.

## 8. Open questions / follow-ups
- Phase 2: Twilio status-callback and incoming webhooks (replies → Contacted, store text). Phase 3: STOP opt-out.
- Make `lead_whatsapp_daily_limit` editable in Automation Settings (Admin-only).
- An Admin "mark unknown outcome as not sent" action, if unknown outcomes turn out to happen in practice.
- Payment reminders send free-form `Body` and likely fail outside the 24 h window (`backend/src/services/notificationService.js:24`). Needs its own spec.
- `POST /automation/settings` should become Admin-only.
