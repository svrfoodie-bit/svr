# Lead Manager

Prospect list + campaigns/templates, with lead → customer conversion.

## Depends on / Used by
- **Depends on:** business-core `customers` table — `Lead.convertToCustomer` reads/inserts customers in a transaction (`backend/src/models/Lead.model.js:159-179`).
- **Used by:** none.
- **Outbound messaging (two ways).** Click-to-chat opens `wa.me` links by hand and only sets the `waSent` flag (`markSent`, `backend/src/models/Lead.model.js:138`). The Admin-only **Twilio template send** (spec 0001) sends an approved Content Template through the same Twilio account and sender as payment reminders; see "Twilio WhatsApp sends" below. Nothing here calls the Meta (CashewFlowX) API.

## Backend
- Routes in `backend/src/routes/business.routes.js` (`/leads*`, `/lead-campaigns*`, `/lead-templates*`); `/leads/clear-all` must stay before `/leads/:id`. No express-validator — status validated manually in `backend/src/controllers/lead.controller.js:6`.
- Model `backend/src/models/Lead.model.js`: filters + 0-based `page`/`limit` pagination (`:42-73`), whitelist update (`:99`), **hard delete** (`:127`, `clearAll` `:148`), bulk create (`:217`).
- `backend/src/models/LeadCampaign.model.js` (LeadCampaign + LeadTemplate); `parseIds` handles TEXT vs JSON columns (`:6`). `markSent` and the Twilio confirm both update `sentIds` through one locked read-and-write (`addSentIdLocked`, `SELECT … FOR UPDATE`).
- Conversion conflict errors carry `error.status`, mapped inline (`backend/src/controllers/lead.controller.js:178`).
- **Status `Converted` is set only by `convertToCustomer`.** `PUT/POST /leads` reject a manual change to Converted (400), and a lead with a `customerId` can't leave Converted (400). Re-saving an unchanged status is allowed, so older hand-marked leads still edit. Bulk import maps Converted → New. Rules: `backend/src/controllers/lead.controller.js:12-17`; tests `backend/tests/leadStatus.test.js`. UI hides Converted from pickers (`MANUAL_STATUSES` in `frontend/src/services/leadService.js`).

## Twilio WhatsApp sends (spec 0001)
- Routes (`backend/src/routes/business.routes.js`): `PUT /lead-templates/:id`; `POST /lead-campaigns/:id/twilio-send` and `/twilio-retry` (**Admin only** via `authorize('Admin')`, the first use of it) answer 202; `GET /lead-campaigns/:id/twilio-messages` (any user) returns progress. Handlers `twilioSend`, `twilioRetry` and `twilioMessages` are on `LeadCampaignController` in `backend/src/controllers/lead.controller.js`; checks run in the spec's order and the first failure wins.
- `backend/src/services/leadWhatsApp.service.js`: one in-process run slot for the whole app (single backend instance assumed), run-start sweeps, one multi-row upsert (no repeat by phone + Content SID across campaigns, rolling 24 h limit on attempts), a send loop of about 1 per second and a status poller side by side, and `waitForIdle()` for tests. An outcome we can't know (timeout, post-dispatch network error, any 5xx, a 2xx with no readable body or SID, crash mid-send) is never resent. A run stops early, deferring the rest, on 401, 429, a setup error (`SETUP_CODES`: sender, template or account) or 5 identical non-recipient failures in a row.
- Model `backend/src/models/LeadWhatsAppMessage.model.js`; tables `lead_whatsapp_messages` (one row per campaign + lead + Content SID) and `lead_whatsapp_attempts` (one row per Twilio call), migration `015_lead_whatsapp_twilio.sql`, mirrored in `create-tables.js`. Templates gain `twilioContentSid`.
- Setting `lead_whatsapp_daily_limit` (default 250, `0` pauses; not editable in the UI yet) and env `LEAD_WA_SEND_INTERVAL_MS`, `LEAD_WA_STATUS_DELAY_MS`, `LEAD_WA_STATUS_TIMEOUT_MS`.
- Tests: `backend/tests/leadWhatsApp.routes.test.js`, `leadWhatsApp.service.test.js`, `notificationService.template.test.js`; real-DB suite `backend/tests/db/leadWhatsApp.db.test.js` (`RUN_DB_TESTS=1`, throwaway local database); manual Sandbox check `backend/tests/manual/leadWhatsApp.sandbox-check.js`.
- Not built yet: Twilio status-callback and reply webhooks, STOP opt-out.

## Data
- Tables `leads`, `lead_campaigns`, `lead_templates` (plus `lead_whatsapp_messages` and `lead_whatsapp_attempts` from 015): bootstrap `backend/create-tables.js:310,337`; changes in `backend/migrations/014_lead_manager_fixes.sql` (status ENUM remap; adds address, category, normalizedPhone, customerId, convertedAt; campaign template/contactIds/sentIds).
- `create-tables.js` mirrors every 014 column and the 015 column and tables, so a fresh `setup-db` DB works before `migrate`; 014 and 015 still run cleanly on top.
- Customer code on conversion is `CUST-<count+1>` — racy under concurrency (inferred).

## Frontend
- `frontend/src/pages/LeadManager.jsx` (single large page, `useDebounce` search, direct toasts), `frontend/src/services/leadService.js` (status styles + API calls via `apiHelpers`). The WhatsApp tab's `TwilioSendPanel` (inside `CampaignDetail`) is the Send via Twilio flow and polls progress every 10 s while any campaign holds the send slot (the API allows 500 requests per 15 min per IP); Send and Retry show only when `useAuthStore().user?.role === 'Admin'`.
