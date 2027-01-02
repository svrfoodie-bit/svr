# Spec: Sync WhatsApp templates from Twilio

| | |
|---|---|
| **Ticket** | — |
| **Project / service** | svr (SVR Cashew Management) |
| **Stack** | Node + Express 4 (CommonJS, raw SQL via mysql2) · React 18 + Vite · MySQL 8 prod / MariaDB local |
| **Rigor** | standard |
| **Status** | Draft |
| **Branch** | feature/whatsapp-template-sync |
| **Touches** | backend/src/services/notificationService.js, backend/src/services/leadTemplateSync.service.js, backend/src/models/LeadCampaign.model.js, backend/src/controllers/lead.controller.js, backend/src/routes/business.routes.js, backend/migrations/017_lead_template_status.sql, backend/create-tables.js, backend/tests/, frontend/src/pages/LeadManager.jsx, frontend/src/services/leadService.js, backend/src/controllers/automation.controller.js, backend/.env.example, frontend/src/pages/AutomationCenter.jsx |
| **Author** | Satyanarayana |
| **Date** | 2027-01-01 |

## 1. Problem / Goal
Templates are typed in by hand, and the app does not know whether WhatsApp approved them. Load them from Twilio with
their approval status, and let only approved ones be sent. Requested by the human on 2027-01-01. Builds on spec 0002.

## 2. Scope
**In scope:** a "Sync templates" button, approval status, the send dropdown, `{{name}}` shown for variable 1.

**Non-goals:** creating or submitting templates; automatic sync; STOP replies; Analytics.

## 3. Proposed change
- Column `lead_templates.twilioStatus VARCHAR(20) NULL` (migration 017 and `create-tables.js`). NULL = never synced.
- `POST /lead-templates/twilio-sync` (Admin). Reads every page of `GET https://content.twilio.com/v1/ContentAndApprovals`
  using the saved Account SID and Auth Token. It works in test mode too: it only reads, and sends nothing.
  - Match on Content SID. Known: update text and status, keep the local name. New: add. No longer in Twilio: `deleted`.
  - No text body, or variables outside the body: not added (`skipped`); a known one becomes `unsupported`.
  - 200 `{ total, added, updated, removed, skipped }`; 400 without credentials; 502 when Twilio fails, and nothing is saved.
  - Page links are followed only on `content.twilio.com`, because the request carries the credentials.
- `twilio-send` in live mode: 400 unless `twilioStatus` is `approved`. Test mode is not restricted on the server.
- Changing a template's Content SID by hand clears `twilioStatus`.
- Screen: approved templates can be picked; `received` / `pending` are listed but disabled, "Pending approval"; other
  statuses are hidden there and shown as a badge under Saved Templates. In test mode, templates with no SID can also be picked.
- Variable 1 is shown as `{{name}}`. The server already fills variable 1 with the lead's name for every template.

### Small settings fixes (added 2027-01-02; the human asked for them on this same branch)
- The Auth Token is shown as its last 4 characters only. A blank or masked value never replaces the saved one.
- Labels: "WhatsApp From (business number)" and an optional "SMS From". The browser no longer fills in the login here.
- `.env.example` lists `PUBLIC_BASE_URL` and `TWILIO_SKIP_SIGNATURE`; the webhooks that read them come later.

## 4. Acceptance criteria
- [ ] **AC1** — Sync adds, updates and marks removed templates, across several pages.
- [ ] **AC2** — A Twilio failure or malformed reply changes nothing, and no credential appears in the response.
- [ ] **AC3** — Non-Admins get 403.
- [ ] **AC4** — A live send of a template that is not approved gives 400, and nothing is sent.
- [ ] **AC5** — `svr_welcome` is sent with `ContentVariables` `{"1": "<lead name>"}`.
- [ ] **AC6** — The dropdown and badges match §3 (manual).

## 5. Rollout
Run migration 017. Templates with a hand-typed SID must be synced once before a live send.
