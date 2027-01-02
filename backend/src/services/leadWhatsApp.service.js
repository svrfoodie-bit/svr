/**
 * Lead WhatsApp campaigns via Twilio Content Templates (spec 0001).
 *
 * One in-process run slot for the whole app. A run is: run-start sweeps -> enqueue (one upsert)
 * -> a send loop (~1/s) and a status poller running side by side -> release the slot in `finally`.
 * Assumes ONE backend instance (true on Render today).
 *
 * Test mode (spec 0002): a run in 'test' uses a fake sender and separate tables. The mode is fixed when the
 * run starts, and anything except exactly 'live' means test.
 */
const logger = require('../config/logger');
const NotificationService = require('./notificationService');
const AutomationSettings = require('../models/AutomationSettings.model');
const { normalisePhone } = require('../models/Lead.model');
const { LeadCampaign } = require('../models/LeadCampaign.model');
const TestProvider = require('./leadWhatsAppTestProvider');
const LeadWhatsAppMessage = require('../models/LeadWhatsAppMessage.model');
const WhatsAppInbox = require('../models/WhatsAppInbox.model');

const DEFAULT_DAILY_LIMIT = 250;
const LIMIT_SETTING = 'lead_whatsapp_daily_limit';
const FINAL_SENT = ['sent', 'delivered', 'read', 'partially_delivered'];
const FINAL_FAILED = ['failed', 'undelivered', 'canceled'];
const MAX_STATUS_ERRORS = 3;
const OPTED_OUT = 'Opted out (replied STOP)';
const TEST_STATUS_DELAY_MS = 3000; // test mode doesn't need to wait 30 s for a fake result
// Twilio errors that mean the sender, template or account is wrong, so every lead would fail the same way:
// account inactive / daily cap, bad From, bad Content SID, template missing / rejected / paused / disabled,
// WhatsApp account locked or disabled. https://www.twilio.com/docs/api/errors
const SETUP_CODES = [
  '20005', '63038', '21212', '21603', '21606', '21660', '21910', '63007', '21654', '21655',
  '63027', '63028', '63040', '63041', '63042', '63020', '63051', '63112',
];
// Errors about one recipient (bad number, opted out, not on WhatsApp): they never stop a run.
const RECIPIENT_CODES = ['21211', '21610', '21614', '63003', '63024', '63032', '63033', '63049'];
const MAX_SAME_FAILURES = 5; // any other error this many times in a row stops the run
const SAVE_RETRY_MS = [500, 1500]; // waits between attempts to save an accepted message

const toMode = (value) => (value === 'live' ? 'live' : 'test');
const senderFor = (mode) => (mode === 'live' ? NotificationService : TestProvider);

// ---- run slot -----------------------------------------------------------------------------------

let slot = null; // { campaignId, mode, drivesCampaign }
let jobPromise = null;

// Synchronous check-and-reserve: callers must not await between their last check and this call.
const reserveSlot = (campaignId, mode) => {
  if (slot) return false;
  slot = { campaignId: Number(campaignId), mode: toMode(mode), drivesCampaign: false };
  return true;
};
const releaseSlot = () => { slot = null; };

// `running` is true only for the campaign whose own rows are queued or accepted in the run; a job that
// only status-checks old rows shows running:false everywhere (activeCampaignId still names the holder).
const getRunState = (campaignId, mode = slot?.mode) => ({
  running: !!slot && slot.drivesCampaign && slot.campaignId === Number(campaignId) && slot.mode === mode,
  activeCampaignId: slot ? slot.campaignId : null,
});

const waitForIdle = async () => {
  while (jobPromise) {
    const p = jobPromise;
    await p;
    if (jobPromise === p) jobPromise = null;
  }
};

// ---- helpers ------------------------------------------------------------------------------------

const envMs = (name, fallback) => {
  const raw = process.env[name];
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const statusDelay = (mode) => {
  const ms = envMs('LEAD_WA_STATUS_DELAY_MS', 30000);
  return mode === 'live' ? ms : Math.min(ms, TEST_STATUS_DELAY_MS);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getLimit = async () => {
  const raw = await AutomationSettings.get(LIMIT_SETTING);
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  return /^\d+$/.test(text) ? Number(text) : DEFAULT_DAILY_LIMIT;
};

// {{1}}: trimmed, every run of whitespace becomes one space (WhatsApp rejects long runs); blank or "Unknown" becomes "there".
const greetingName = (name) => {
  const cleaned = String(name || '').replace(/\s+/g, ' ').trim();
  return cleaned === '' || cleaned === 'Unknown' ? 'there' : cleaned;
};

const validPhone = (lead) => {
  const digits = lead.normalizedPhone || normalisePhone(lead.phone || '');
  return /^91[6-9]\d{9}$/.test(String(digits)) ? `+${digits}` : null;
};

const parseVars = (text) => {
  try { return JSON.parse(text) || {}; } catch { return {}; }
};

const placeholdersIn = (content) => {
  const found = new Set();
  for (const m of String(content || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)) found.add(String(parseInt(m[1], 10)));
  return found;
};

/**
 * Validates `variables` for POST twilio-send against the template text (spec §4.1).
 * Returns { error } with the exact 400 message, or { variables } (a plain object of strings).
 */
const validateVariables = (content, variables) => {
  const vars = variables === undefined ? {} : variables;
  if (vars === null || typeof vars !== 'object' || Array.isArray(vars)) {
    return { error: 'variables must be an object' };
  }
  const inTemplate = placeholdersIn(content);
  inTemplate.delete('1');

  for (const key of Object.keys(vars)) {
    if (key === '1') return { error: '{{1}} is always the lead name' };
    if (!/^[2-9]$|^[1-9]\d+$/.test(key) || !inTemplate.has(key)) return { error: `{{${key}}} is not in this template` };
  }
  for (const n of [...inTemplate].sort((a, b) => a - b)) {
    if (!Object.prototype.hasOwnProperty.call(vars, n)) return { error: `Missing value for {{${n}}}` };
  }
  for (const [key, value] of Object.entries(vars)) {
    const ok = typeof value === 'string'
      && Array.from(value).length >= 1 && Array.from(value).length <= 200
      && !/[\r\n\t]/.test(value) && !/ {5,}/.test(value);
    if (!ok) return { error: `Value for {{${key}}} is invalid` };
  }
  return { variables: vars };
};

// ---- run start + enqueue ------------------------------------------------------------------------

// (a) queued -> deferred, (b) sending -> failed UNKNOWN_OUTCOME, (c) old accepted rows to status-check.
const runStart = async (msg) => {
  await msg.sweepQueued();
  await msg.sweepSending();
  return msg.getOldAccepted();
};

/**
 * Rules 1-7 of spec §4.1. `items`: { leadId, contentSid, templateId, extraVars | storedVariables, toNumber?, isRetry? }.
 * Writes every row in one upsert and returns the Summary counts (without running / activeCampaignId).
 */
const enqueue = async (msg, campaign, items, userId) => {
  const summary = { queued: 0, skipped: { noPhone: 0, alreadySent: 0, leadMissing: 0, optedOut: 0 }, deferred: 0 };
  const rows = [];
  const sorted = [...items].sort((a, b) => a.leadId - b.leadId);
  const leadIds = [...new Set(sorted.map((i) => i.leadId))];
  const sids = [...new Set(sorted.map((i) => i.contentSid))];

  const leads = new Map((await msg.getLeadsByIds(leadIds)).map((l) => [Number(l.id), l]));
  const own = new Map((await msg.getOwnRows(campaign.id, leadIds, sids)).map((r) => [`${r.leadId}|${r.contentSid}`, r]));

  const base = (item, extra) => ({
    leadId: item.leadId, campaignId: campaign.id, templateId: item.templateId ?? null,
    contentSid: item.contentSid, createdBy: userId ?? null, ...extra,
  });

  const candidates = [];
  for (const item of sorted) {
    const lead = leads.get(item.leadId);
    if (!lead) {
      summary.skipped.leadMissing += 1;
      if (item.isRetry) {
        rows.push(base(item, { contentVariables: item.storedVariables, toNumber: item.toNumber ?? null, status: 'skipped', errorMessage: 'Lead deleted' }));
      }
      continue;
    }
    const existing = own.get(`${item.leadId}|${item.contentSid}`);
    if (existing && (['sending', 'accepted', 'sent'].includes(existing.status)
      || (existing.status === 'failed' && msg.isUnknownCode(existing.errorCode)))) {
      summary.skipped.alreadySent += 1;
      continue;
    }
    const contentVariables = item.isRetry
      ? item.storedVariables
      : JSON.stringify({ 1: greetingName(lead.name), ...(item.extraVars || {}) });
    const toNumber = validPhone(lead);
    if (!toNumber) {
      summary.skipped.noPhone += 1;
      rows.push(base(item, { contentVariables, toNumber: null, status: 'skipped', errorMessage: 'No valid phone' }));
      continue;
    }
    candidates.push({ item, contentVariables, toNumber });
  }

  const numbers = [...new Set(candidates.map((c) => c.toNumber))];
  const optedOut = await WhatsAppInbox.getOptedOut(numbers);
  const blocked = await msg.getBlockedKeys(numbers, sids);
  const seen = new Set();
  const sendable = [];
  for (const c of candidates) { // lowest lead id first, so it wins a duplicate phone inside the batch
    const key = `${c.toNumber}|${c.item.contentSid}`;
    if (optedOut.has(c.toNumber)) {
      summary.skipped.optedOut += 1;
      rows.push(base(c.item, { contentVariables: c.contentVariables, toNumber: c.toNumber, status: 'skipped', errorMessage: OPTED_OUT }));
    } else if (blocked.has(key) || seen.has(key)) {
      summary.skipped.alreadySent += 1;
      rows.push(base(c.item, { contentVariables: c.contentVariables, toNumber: c.toNumber, status: 'skipped', errorMessage: 'Already sent' }));
    } else {
      seen.add(key);
      sendable.push(c);
    }
  }

  const limit = await getLimit();
  const used = await msg.getUsedLast24h();
  const room = Math.max(0, limit - used);
  sendable.forEach((c, index) => {
    const queued = index < room;
    if (queued) summary.queued += 1; else summary.deferred += 1;
    rows.push(base(c.item, {
      contentVariables: c.contentVariables, toNumber: c.toNumber,
      status: queued ? 'queued' : 'deferred', errorMessage: queued ? null : 'Daily limit reached',
    }));
  });

  await msg.upsertMany(rows);
  return { ...summary, limit, usedLast24h: used };
};

// ---- the job ------------------------------------------------------------------------------------

// Twilio already has the message, so losing its SID to a short database error would lose track of it.
// Only the save is retried, never the send.
const saveAccepted = async (msg, rowId, sent) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await msg.markAccepted(rowId, sent.sid, sent.status);
      return;
    } catch (err) {
      if (attempt >= SAVE_RETRY_MS.length) {
        logger.error(`Lead WhatsApp could not save message ${rowId}: Twilio accepted it as ${sent.sid} (${err.message})`);
        throw err;
      }
      await sleep(SAVE_RETRY_MS[attempt]);
    }
  }
};

const sendLoop = async (run) => {
  const { campaignId, cfg, msg, sender } = run;
  const interval = envMs('LEAD_WA_SEND_INTERVAL_MS', 1000);
  const delay = statusDelay(run.mode);
  const timeout = envMs('LEAD_WA_STATUS_TIMEOUT_MS', 300000);
  try {
    const rows = await msg.getQueued(campaignId);
    let first = true;
    let lastCode = null; // the same non-recipient error in a row, and how many times
    let sameFailures = 0;
    for (const row of rows) {
      if (!first) await sleep(interval);
      first = false;

      if (run.stopCode) { // set below, or by the status check
        await msg.deferQueued(campaignId, `Stopped after Twilio error ${run.stopCode}`);
        break;
      }
      if ((await msg.getUsedLast24h()) >= (await getLimit())) {
        await msg.deferQueued(campaignId, 'Daily limit reached');
        break;
      }
      if (!(await LeadCampaign.getById(campaignId))) {
        await msg.skipQueued(campaignId, 'Campaign deleted');
        break;
      }
      const [lead] = await msg.getLeadsByIds([row.leadId]);
      if (!lead) {
        await msg.markSkipped(row.id, 'Lead deleted');
        continue;
      }
      // Checked again here, because a STOP can arrive while a long send is running.
      if ((await WhatsAppInbox.getOptedOut([row.toNumber])).has(row.toNumber)) {
        await msg.markSkipped(row.id, OPTED_OUT);
        continue;
      }
      if (!(await msg.markSending(row.id))) continue;

      let sent;
      try {
        sent = await sender.sendWhatsAppTemplate(row.toNumber, row.contentSid, parseVars(row.contentVariables), cfg);
      } catch (err) {
        const code = err.code || 'UNKNOWN_OUTCOME';
        if (err.httpStatus === 401 || code === '20003') {
          await msg.markFailed(row.id, code, err.message);
          await msg.failQueued(campaignId, code, err.message);
          break;
        }
        if (err.httpStatus === 429 || code === '20429') {
          await msg.markDeferred(row.id, 'Twilio rate limit');
          await msg.deferQueued(campaignId, 'Twilio rate limit');
          break;
        }
        await msg.markFailed(row.id, code, err.message);
        const aboutRecipient = RECIPIENT_CODES.includes(code);
        sameFailures = !aboutRecipient && code === lastCode ? sameFailures + 1 : 1;
        lastCode = aboutRecipient ? null : code;
        if (SETUP_CODES.includes(code) || (!aboutRecipient && sameFailures >= MAX_SAME_FAILURES)) run.stopCode = code;
        continue;
      }
      lastCode = null;
      sameFailures = 0;

      await saveAccepted(msg, row.id, sent);
      const now = Date.now();
      run.tracked.push({
        id: row.id, sid: sent.sid, leadId: row.leadId, campaignId, lastStatus: sent.status,
        nextPollAt: now + delay, deadline: now + timeout, errors: 0, thisRun: true,
      });
    }
  } catch (err) {
    logger.error(`Lead WhatsApp send loop stopped: ${err.message}`);
    try { await msg.deferQueued(campaignId, 'Interrupted before send'); } catch (e) { logger.error(`Lead WhatsApp cleanup failed: ${e.message}`); }
  } finally {
    run.sendDone = true;
  }
};

const dropTracked = (run, entry) => {
  const i = run.tracked.indexOf(entry);
  if (i >= 0) run.tracked.splice(i, 1);
};

// One status check. Resolves the row per spec §4.2, or leaves it tracked for the next interval.
const checkOne = async (run, entry, delay, timeout) => {
  const { msg, sender } = run;
  let status = null;
  try {
    status = await sender.getMessageStatus(entry.sid, run.cfg);
  } catch (err) {
    logger.warn(`Lead WhatsApp status check failed for message ${entry.id}: ${err.code || err.message}`);
  }
  if (entry.deadline === null) entry.deadline = Date.now() + timeout; // old rows: window starts at first poll

  const twilioStatus = status ? String(status.status || '') : null;
  if (twilioStatus && FINAL_FAILED.includes(twilioStatus)) {
    const code = status.errorCode !== null && status.errorCode !== undefined ? String(status.errorCode) : twilioStatus.toUpperCase();
    await msg.markFailed(entry.id, code, status.errorMessage || `Twilio reported ${twilioStatus}`, twilioStatus);
    if (entry.thisRun && SETUP_CODES.includes(code)) run.stopCode = code; // old rows may use another template
    dropTracked(run, entry);
    return;
  }
  const confirmed = twilioStatus && FINAL_SENT.includes(twilioStatus);
  if (confirmed || Date.now() >= entry.deadline) {
    await msg.confirmSent({ id: entry.id, leadId: entry.leadId, campaignId: entry.campaignId }, twilioStatus);
    dropTracked(run, entry);
    return;
  }
  if (twilioStatus && twilioStatus !== entry.lastStatus) {
    entry.lastStatus = twilioStatus;
    await msg.setTwilioStatus(entry.id, twilioStatus);
  }
  entry.nextPollAt = Date.now() + delay;
};

const statusLoop = async (run) => {
  const delay = statusDelay(run.mode);
  const timeout = envMs('LEAD_WA_STATUS_TIMEOUT_MS', 300000);
  while (!(run.sendDone && run.tracked.length === 0)) {
    const now = Date.now();
    const due = run.tracked.filter((t) => t.nextPollAt <= now);
    if (due.length === 0) {
      const next = run.tracked.length ? Math.min(...run.tracked.map((t) => t.nextPollAt)) - now : 10;
      await sleep(Math.min(Math.max(next, 1), 250));
      continue;
    }
    for (const entry of due) {
      try {
        await checkOne(run, entry, delay, timeout);
      } catch (err) {
        entry.errors += 1;
        logger.error(`Lead WhatsApp could not resolve message ${entry.id}: ${err.message}`);
        if (entry.errors >= MAX_STATUS_ERRORS) dropTracked(run, entry); // stays `accepted`; re-checked at the next run start
        else entry.nextPollAt = Date.now() + delay;
      }
    }
  }
};

const launch = (campaignId, cfg, mode, msg, oldAccepted) => {
  const run = { campaignId, cfg, mode, msg, sender: senderFor(mode), tracked: [], sendDone: false, stopCode: null };
  const now = Date.now();
  for (const row of oldAccepted) {
    run.tracked.push({
      id: row.id, sid: row.twilioSid, leadId: row.leadId, campaignId: row.campaignId, lastStatus: row.twilioStatus,
      nextPollAt: now, deadline: null, errors: 0,
    });
  }
  const p = (async () => {
    try {
      await Promise.all([sendLoop(run), statusLoop(run)]);
    } catch (err) {
      logger.error(`Lead WhatsApp run failed: ${err.message}`);
    } finally {
      releaseSlot();
    }
  })();
  jobPromise = p;
  p.then(() => { if (jobPromise === p) jobPromise = null; });
};

// Shared by send and retry. The caller has already reserved the slot; it is released here
// unless a job takes it over.
const begin = async ({ campaign, cfg, userId, mode: rawMode, buildItems }) => {
  const mode = toMode(rawMode);
  const msg = LeadWhatsAppMessage.forMode(mode);
  let launched = false;
  try {
    slot.mode = mode;
    const oldAccepted = await runStart(msg);
    const summary = await enqueue(msg, campaign, await buildItems(msg), userId);
    if (summary.queued > 0 || oldAccepted.length > 0) {
      if (summary.queued > 0) slot.drivesCampaign = true;
      launch(campaign.id, cfg, mode, msg, oldAccepted);
      launched = true;
    }
    // No job started: the slot is released at once, so nothing is active.
    const { running, activeCampaignId } = launched ? getRunState(campaign.id) : { running: false, activeCampaignId: null };
    return {
      queued: summary.queued, skipped: summary.skipped, deferred: summary.deferred,
      running, activeCampaignId, limit: summary.limit, usedLast24h: summary.usedLast24h, mode,
    };
  } finally {
    if (!launched) releaseSlot();
  }
};

// In test mode a template may have no Content SID yet: use a made-up one that can't be a real template.
const placeholderSid = (templateId) => `HX${String(templateId).padStart(32, '0')}`;

const startSend = ({ campaign, template, variables, cfg, userId, mode }) => begin({
  campaign, cfg, userId, mode,
  buildItems: async () => campaign.contactIds.map((leadId) => ({
    leadId, contentSid: template.twilioContentSid || (toMode(mode) === 'test' ? placeholderSid(template.id) : null), templateId: template.id, extraVars: variables,
  })),
});

const startRetry = ({ campaign, cfg, userId, mode }) => begin({
  campaign, cfg, userId, mode,
  buildItems: async (msg) => (await msg.getRetryable(campaign.id)).map((r) => ({
    leadId: r.leadId, contentSid: r.contentSid, templateId: r.templateId,
    storedVariables: r.contentVariables, toNumber: r.toNumber, isRetry: true,
  })),
});

const getProgress = async (campaignId, rawMode) => {
  const mode = toMode(rawMode);
  const msg = LeadWhatsAppMessage.forMode(mode);
  const { counts, messages } = await msg.getProgress(Number(campaignId));
  const [limit, usedLast24h] = await Promise.all([getLimit(), msg.getUsedLast24h()]);
  return { ...getRunState(campaignId, mode), counts, limit, usedLast24h, messages, mode };
};

// Empties the test tables. Returns false when a run is active (nothing is deleted).
const clearTestData = async () => {
  if (!reserveSlot(0, 'test')) return false;
  try {
    await LeadWhatsAppMessage.forMode('test').clearAll();
    return true;
  } finally {
    releaseSlot();
  }
};

module.exports = {
  reserveSlot, releaseSlot, getRunState, waitForIdle,
  validateVariables, startSend, startRetry, getProgress, clearTestData, toMode,
};
