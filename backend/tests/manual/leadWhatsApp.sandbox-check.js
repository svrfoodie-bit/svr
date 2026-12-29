#!/usr/bin/env node
/**
 * MANUAL check for spec 0001 (AC18, AC19, and the live check in section 6.1). NOT run by Jest:
 * the file name has no ".test." / ".spec." part, so Jest's default matcher skips it.
 *
 * What it does: drives ONE real Twilio send through the running API, as an Admin, for a 2-lead campaign
 * (your phone, which must have joined the Twilio Sandbox, plus a lead with no phone), checks the result
 * (1 sent, 1 skipped), cleans up what it created, then prints the browser checklist for AC18 and AC19.
 *
 * It spends money (a real WhatsApp message), so it does nothing unless CONFIRM_SEND=1.
 *
 * Usage (Git Bash; the backend must be running and Twilio set up in Automation Settings):
 *   ADMIN_USER=you ADMIN_PASSWORD=... SANDBOX_PHONE=9876543210 CONTENT_SID=HXxxxxxxxx... \
 *   CONFIRM_SEND=1 node backend/tests/manual/leadWhatsApp.sandbox-check.js
 *
 * Optional: API_BASE (default http://localhost:5000/api/v1), KEEP=1 to keep the rows it created.
 * Note: it never reads or prints the Twilio credentials; they stay in Automation Settings.
 */
const API_BASE = (process.env.API_BASE || 'http://localhost:5000/api/v1').replace(/\/$/, '');
const { ADMIN_USER, ADMIN_PASSWORD, SANDBOX_PHONE, CONTENT_SID } = process.env;
const CONFIRM = process.env.CONFIRM_SEND === '1';
const KEEP = process.env.KEEP === '1';
const POLL_MS = 3000;
const GIVE_UP_MS = 4 * 60 * 1000;

const CHECKLIST = `
Browser checklist (Lead Manager > WhatsApp tab). Tick each line.

AC18  "Send via Twilio" flow
  [ ] As an Admin, open a send group: a "Send via Twilio" button is shown.
  [ ] Click it: only templates that have a Twilio Content SID are listed.
  [ ] Choosing a template with {{2}} (and {{3}}...) shows one input per placeholder, none for {{1}}.
  [ ] The preview is labelled "Preview (your saved text; Twilio sends the approved version)"
      and shows the first contact that has a valid phone, with {{1}} = that contact's name.
  [ ] "Confirm and send" starts the run; the progress panel updates about every 10 seconds until it stops.
  [ ] When it stops, failed and deferred rows are listed with a reason, and a "Retry" button re-queues them.
  [ ] Log in as a Manager and as a User: no "Send via Twilio" or "Retry" button appears.
  [ ] While another group is sending: Send is disabled and "Another campaign is sending" is shown.

AC19  click-to-chat is unchanged
  [ ] In a send group, "Open" on a contact opens wa.me with the {{name}} message, as before.
  [ ] That contact moves to "Sent", the progress bar updates, and a New lead becomes Contacted.
  [ ] The Contacts tab WhatsApp button still opens wa.me for a single contact.
`;

const call = async (method, path, token, body) => {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
};

const must = (res, expectedStatus, what) => {
  if (res.status !== expectedStatus) {
    throw new Error(`${what}: expected HTTP ${expectedStatus}, got ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (!ADMIN_USER || !ADMIN_PASSWORD || !SANDBOX_PHONE || !CONTENT_SID) {
    console.log('Missing ADMIN_USER, ADMIN_PASSWORD, SANDBOX_PHONE or CONTENT_SID. See the usage in this file.');
    console.log(CHECKLIST);
    process.exitCode = 1;
    return;
  }
  if (!/^HX[0-9a-fA-F]{32}$/.test(CONTENT_SID)) throw new Error('CONTENT_SID must look like HX followed by 32 hex characters');
  if (!CONFIRM) {
    console.log(`Dry run. Would send one real WhatsApp template message to ${SANDBOX_PHONE} through ${API_BASE}.`);
    console.log('Set CONFIRM_SEND=1 to do it.');
    console.log(CHECKLIST);
    return;
  }

  const created = { leads: [], campaign: null, template: null };
  const login = must(await call('POST', '/auth/login', null, { username: ADMIN_USER, password: ADMIN_PASSWORD }), 200, 'login');
  const token = login.token;
  if (login.user?.role !== 'Admin') throw new Error(`User "${ADMIN_USER}" has role ${login.user?.role}, not Admin`);
  console.log('Logged in as an Admin.');

  try {
    const stamp = new Date().toISOString().slice(0, 19);
    const template = must(await call('POST', '/lead-templates', token, {
      name: `Sandbox check ${stamp}`, content: 'Hello {{1}}, this is a sandbox check {{2}}', twilioContentSid: CONTENT_SID,
    }), 201, 'create template');
    created.template = template.id;

    for (const lead of [
      { name: 'Sandbox Check Joined', phone: SANDBOX_PHONE, source: 'Manual' },
      { name: 'Sandbox Check No Phone', phone: '', source: 'Manual' },
    ]) {
      const made = must(await call('POST', '/leads', token, lead), 201, 'create lead');
      created.leads.push(made.data.id);
    }
    const campaign = must(await call('POST', '/lead-campaigns', token, {
      name: `Sandbox check ${stamp}`, contactIds: created.leads, template: 'sandbox check',
    }), 201, 'create campaign');
    created.campaign = campaign.data.id;

    const sent = must(await call('POST', `/lead-campaigns/${created.campaign}/twilio-send`, token, {
      templateId: created.template, variables: { 2: '(Phase 1 sandbox check)' },
    }), 202, 'twilio-send');
    console.log('Send accepted:', JSON.stringify(sent.data));
    if (sent.data.queued !== 1 || sent.data.skipped.noPhone !== 1) {
      console.log('UNEXPECTED: expected queued 1 and skipped.noPhone 1.');
      process.exitCode = 1;
    }

    // Wait for the run to end: running false and nothing still queued / sending / accepted.
    const started = Date.now();
    let progress;
    for (;;) {
      progress = must(await call('GET', `/lead-campaigns/${created.campaign}/twilio-messages`, token), 200, 'progress').data;
      const c = progress.counts;
      console.log(`  running=${progress.running} counts=${JSON.stringify(c)}`);
      if (!progress.running && c.queued + c.sending + c.accepted === 0) break;
      if (Date.now() - started > GIVE_UP_MS) throw new Error('Gave up waiting for the run to finish');
      await sleep(POLL_MS);
    }

    const ok = progress.counts.sent === 1 && progress.counts.skipped === 1;
    console.log(ok ? 'PASS: 1 sent, 1 skipped. Check your phone: the message should have arrived.' : 'FAIL: expected 1 sent and 1 skipped.');
    for (const m of progress.messages) {
      console.log(`  - ${m.leadName}: ${m.status}${m.twilioStatus ? ` (twilio: ${m.twilioStatus})` : ''}${m.errorCode ? ` [${m.errorCode}] ${m.errorMessage || ''}` : ''}`);
    }
    if (!ok) process.exitCode = 1;
  } finally {
    if (KEEP) {
      console.log('KEEP=1: leaving the created template, leads and campaign in place.', JSON.stringify(created));
    } else {
      for (const id of created.leads) await call('DELETE', `/leads/${id}`, token).catch(() => {});
      if (created.campaign) await call('DELETE', `/lead-campaigns/${created.campaign}`, token).catch(() => {});
      if (created.template) await call('DELETE', `/lead-templates/${created.template}`, token).catch(() => {});
      console.log('Cleaned up the template, leads and campaign it created (the message log rows stay).');
    }
  }
  console.log(CHECKLIST);
}

main().catch((err) => {
  console.error(`Check failed: ${err.message}`);
  process.exitCode = 1;
});
