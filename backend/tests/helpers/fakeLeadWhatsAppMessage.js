// In-memory stand-in for models/LeadWhatsAppMessage.model.js, so service and route tests can drive the
// real service logic without SQL. It mirrors the model's API and the upsert guard. The SQL itself is
// checked against the real model text (leadWhatsApp.service.test.js) and a real database
// (db/leadWhatsApp.db.test.js).
const UNKNOWN = ['UNKNOWN_OUTCOME', 'TIMEOUT', 'NETWORK_AFTER_DISPATCH'];
const isUnknownCode = (code) => UNKNOWN.includes(code) || /^HTTP_[25]\d\d$/.test(code || '');

const createFake = () => {
  const fake = {
    rows: [],
    leads: new Map(),
    attempts: [], // epoch ms of each Twilio attempt
    sentIds: new Map(), // campaignId -> [leadId]
    nextId: 1,

    reset() {
      fake.rows = [];
      fake.leads = new Map();
      fake.attempts = [];
      fake.sentIds = new Map();
      fake.nextId = 1;
    },

    // test helpers
    addLead(lead) { fake.leads.set(lead.id, { waSent: 0, status: 'New', normalizedPhone: null, phone: null, name: 'Lead', ...lead }); },
    addRow(row) {
      const full = {
        id: fake.nextId++, templateId: 1, contentVariables: '{"1":"x"}', toNumber: null, status: 'queued',
        twilioStatus: null, errorCode: null, errorMessage: null, twilioSid: null, createdBy: 1, sentAt: null, ...row,
      };
      fake.rows.push(full);
      return full;
    },
    row: (campaignId, leadId) => fake.rows.find((r) => r.campaignId === campaignId && r.leadId === leadId),

    // ---- model API ----
    STATUSES: ['queued', 'sending', 'accepted', 'sent', 'failed', 'skipped', 'deferred'],
    isUnknownCode,

    async sweepQueued() {
      fake.rows.filter((r) => r.status === 'queued').forEach((r) => Object.assign(r, { status: 'deferred', errorCode: null, errorMessage: 'Interrupted before send' }));
    },
    async sweepSending() {
      fake.rows.filter((r) => r.status === 'sending').forEach((r) => Object.assign(r, { status: 'failed', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'Interrupted — check the Twilio console' }));
    },
    async getOldAccepted() {
      return fake.rows.filter((r) => r.status === 'accepted' && r.twilioSid).map((r) => ({ ...r }));
    },
    async getLeadsByIds(ids) { return ids.filter((id) => fake.leads.has(id)).map((id) => ({ ...fake.leads.get(id) })); },
    async getOwnRows(campaignId, leadIds, sids) {
      return fake.rows.filter((r) => r.campaignId === campaignId && leadIds.includes(r.leadId) && sids.includes(r.contentSid)).map((r) => ({ ...r }));
    },
    async getBlockedKeys(numbers, sids) {
      const keys = fake.rows
        .filter((r) => numbers.includes(r.toNumber) && sids.includes(r.contentSid)
          && (['accepted', 'sent'].includes(r.status) || (r.status === 'failed' && isUnknownCode(r.errorCode))))
        .map((r) => `${r.toNumber}|${r.contentSid}`);
      return new Set(keys);
    },
    async getUsedLast24h() { return fake.attempts.filter((t) => t >= Date.now() - 24 * 3600 * 1000).length; },
    async upsertMany(rows) {
      for (const r of rows) {
        const old = fake.rows.find((x) => x.campaignId === r.campaignId && x.leadId === r.leadId && x.contentSid === r.contentSid);
        if (!old) {
          fake.addRow({ ...r, errorMessage: r.errorMessage ?? null });
        } else if (['failed', 'deferred', 'skipped'].includes(old.status) && !isUnknownCode(old.errorCode)) {
          Object.assign(old, {
            templateId: r.templateId ?? null, contentVariables: r.contentVariables ?? null, toNumber: r.toNumber ?? null,
            createdBy: r.createdBy ?? null, errorMessage: r.errorMessage ?? null,
            twilioStatus: null, twilioSid: null, sentAt: null, errorCode: null, status: r.status,
          });
        }
      }
    },
    async getQueued(campaignId) { return fake.rows.filter((r) => r.campaignId === campaignId && r.status === 'queued').sort((a, b) => a.id - b.id).map((r) => ({ ...r })); },
    async getRetryable(campaignId) {
      return fake.rows.filter((r) => r.campaignId === campaignId && (r.status === 'deferred' || (r.status === 'failed' && !isUnknownCode(r.errorCode)))).map((r) => ({ ...r }));
    },
    async markSending(id) {
      const r = fake.rows.find((x) => x.id === id);
      if (!r || r.status !== 'queued') return false;
      r.status = 'sending';
      fake.attempts.push(Date.now());
      return true;
    },
    async markAccepted(id, sid, twilioStatus) { Object.assign(fake.rows.find((x) => x.id === id), { status: 'accepted', twilioSid: sid, twilioStatus, sentAt: new Date(), errorCode: null, errorMessage: null }); },
    async markFailed(id, code, message, twilioStatus = null) {
      const r = fake.rows.find((x) => x.id === id);
      Object.assign(r, { status: 'failed', errorCode: code, errorMessage: message, twilioStatus: twilioStatus ?? r.twilioStatus });
    },
    async markDeferred(id, message) { Object.assign(fake.rows.find((x) => x.id === id), { status: 'deferred', errorCode: null, errorMessage: message }); },
    async markSkipped(id, message) { Object.assign(fake.rows.find((x) => x.id === id), { status: 'skipped', errorCode: null, errorMessage: message }); },
    async deferQueued(campaignId, message) { fake.rows.filter((r) => r.campaignId === campaignId && r.status === 'queued').forEach((r) => Object.assign(r, { status: 'deferred', errorCode: null, errorMessage: message })); },
    async skipQueued(campaignId, message) { fake.rows.filter((r) => r.campaignId === campaignId && r.status === 'queued').forEach((r) => Object.assign(r, { status: 'skipped', errorCode: null, errorMessage: message })); },
    async failQueued(campaignId, code, message) { fake.rows.filter((r) => r.campaignId === campaignId && r.status === 'queued').forEach((r) => Object.assign(r, { status: 'failed', errorCode: code, errorMessage: message })); },
    async setTwilioStatus(id, st) { fake.rows.find((x) => x.id === id).twilioStatus = st; },
    async confirmSent(row, twilioStatus) {
      const r = fake.rows.find((x) => x.id === row.id);
      if (!r || r.status !== 'accepted') return false;
      Object.assign(r, { status: 'sent', twilioStatus: twilioStatus ?? r.twilioStatus, errorCode: null, errorMessage: null });
      const lead = fake.leads.get(row.leadId);
      if (lead) { lead.waSent = 1; if (lead.status === 'New') lead.status = 'Contacted'; }
      const list = fake.sentIds.get(row.campaignId) || [];
      if (!list.includes(row.leadId)) list.push(row.leadId);
      fake.sentIds.set(row.campaignId, list);
      return true;
    },
    async getProgress(campaignId) {
      const counts = Object.fromEntries(fake.STATUSES.map((s) => [s, 0]));
      const mine = fake.rows.filter((r) => r.campaignId === campaignId);
      mine.forEach((r) => { counts[r.status] += 1; });
      // Same order as the real query: plain failed, unknown-outcome failed, deferred, then the rest.
      const rank = (r) => {
        if (r.status === 'failed') return isUnknownCode(r.errorCode) ? 1 : 0;
        return r.status === 'deferred' ? 2 : 3;
      };
      const messages = [...mine].sort((a, b) => rank(a) - rank(b) || b.id - a.id).slice(0, 1000).map((r) => ({
        id: r.id, leadId: r.leadId, leadName: fake.leads.get(r.leadId)?.name ?? null, toNumber: r.toNumber, status: r.status,
        twilioStatus: r.twilioStatus, errorCode: r.errorCode, errorMessage: r.errorMessage, twilioSid: r.twilioSid, sentAt: r.sentAt, createdAt: r.createdAt || null,
      }));
      return { counts, messages };
    },
  };
  return fake;
};

// Two separate stores, like the two pairs of tables (spec 0002). Leads are shared.
const live = createFake();
const test = createFake();
const resetLive = live.reset;
const resetTest = test.reset;
live.reset = () => {
  resetLive();
  resetTest();
  test.leads = live.leads;
};
test.confirmSent = async (row, twilioStatus) => { // the lead and the campaign are never touched
  const r = test.rows.find((x) => x.id === row.id);
  if (!r || r.status !== 'accepted') return false;
  Object.assign(r, { status: 'sent', twilioStatus: twilioStatus ?? r.twilioStatus });
  return true;
};
test.clearAll = async () => { test.rows = []; test.attempts = []; };
live.test = test;
live.forMode = (mode) => (mode === 'live' ? live : test);

module.exports = live;
