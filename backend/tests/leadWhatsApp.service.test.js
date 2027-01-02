jest.mock('../src/config/database', () => ({
  promisePool: { query: jest.fn(), getConnection: jest.fn() },
}));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The service runs against an in-memory copy of the message model. The real model's SQL is checked
// further down (with the database mocked) and against a real database in db/leadWhatsApp.db.test.js.
jest.mock('../src/models/LeadWhatsAppMessage.model', () => require('./helpers/fakeLeadWhatsAppMessage'));
jest.mock('../src/models/WhatsAppInbox.model', () => ({ getOptedOut: jest.fn(async () => new Set()) })); // nobody replied STOP
jest.mock('../src/models/AutomationSettings.model', () => ({ get: jest.fn(), getAll: jest.fn() }));
jest.mock('../src/models/LeadCampaign.model', () => ({
  LeadCampaign: {
    getById: jest.fn(),
    addSentIdLocked: jest.requireActual('../src/models/LeadCampaign.model').LeadCampaign.addSentIdLocked,
  },
  LeadTemplate: {},
}));

const { promisePool } = require('../src/config/database');
const logger = require('../src/config/logger');
const AutomationSettings = require('../src/models/AutomationSettings.model');
const { LeadCampaign } = require('../src/models/LeadCampaign.model');
const fake = require('./helpers/fakeLeadWhatsAppMessage');
const Svc = require('../src/services/leadWhatsApp.service');
const RealMsg = jest.requireActual('../src/models/LeadWhatsAppMessage.model');

const SID = `HX${'a'.repeat(32)}`;
const OTHER_SID = `HX${'b'.repeat(32)}`;
const cfg = { accountSid: 'ACtest', authToken: 'tok', from: 'whatsapp:+14155238886' };
const template = { id: 1, name: 'Offer', content: 'Hello {{1}}, W240 at {{2}}', twilioContentSid: SID };
const HOUR = 3600 * 1000;

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

let campaigns;
let settings;
let sendImpl;
let statusImpl;
let sidCounter;

const posts = () => global.fetch.mock.calls.filter((c) => c[1].method === 'POST').map((c) => new URLSearchParams(c[1].body));
const gets = () => global.fetch.mock.calls.filter((c) => c[1].method === 'GET').map((c) => c[0]);

const addCampaign = (id, contactIds) => {
  const c = { id, name: `Campaign ${id}`, contactIds, sentIds: [] };
  campaigns.set(id, c);
  return c;
};
// A lead with a valid Indian mobile derived from its id.
const addLead = (id, over = {}) => fake.addLead({ id, name: `Lead ${id}`, phone: `98765432${String(id).padStart(2, '0')}`, ...over });
const phoneOf = (id) => `+9198765432${String(id).padStart(2, '0')}`;

const sendCampaign = async (campaign, variables = { 2: '₹850/kg' }, tpl = template) => {
  expect(Svc.reserveSlot(campaign.id)).toBe(true);
  const summary = await Svc.startSend({ campaign, template: tpl, variables, cfg, userId: 9, mode: 'live' });
  await Svc.waitForIdle();
  return summary;
};
const retryCampaign = async (campaign) => {
  expect(Svc.reserveSlot(campaign.id)).toBe(true);
  const summary = await Svc.startRetry({ campaign, cfg, userId: 9, mode: 'live' });
  await Svc.waitForIdle();
  return summary;
};

beforeAll(() => {
  process.env.LEAD_WA_SEND_INTERVAL_MS = '0';
  process.env.LEAD_WA_STATUS_DELAY_MS = '0';
  process.env.LEAD_WA_STATUS_TIMEOUT_MS = '60000';
});

beforeEach(() => {
  jest.clearAllMocks();
  fake.reset();
  Svc.releaseSlot();
  campaigns = new Map();
  settings = { lead_whatsapp_daily_limit: '250' };
  sidCounter = 0;
  sendImpl = async () => reply(201, { sid: `SM${++sidCounter}`, status: 'queued' });
  statusImpl = async () => reply(200, { status: 'delivered' });
  AutomationSettings.get.mockImplementation(async (key) => settings[key] ?? null);
  LeadCampaign.getById.mockImplementation(async (id) => campaigns.get(Number(id)) || null);
  global.fetch = jest.fn((url, opts) => {
    if (opts.method === 'POST') return sendImpl(new URLSearchParams(opts.body));
    return statusImpl(decodeURIComponent(url.match(/Messages\/([^.]+)\.json/)[1]));
  });
});

afterAll(() => { Svc.releaseSlot(); });

// ------------------------------------------------------------------------------------------------
describe('AC5 enqueue: phones, names, missing lead', () => {
  test('lead A is queued with the "there" greeting; no-phone leads and a deleted lead are counted and never sent', async () => {
    fake.addLead({ id: 1, name: 'Unknown', phone: '9876543210' });
    fake.addLead({ id: 2, name: 'B', phone: null });
    fake.addLead({ id: 3, name: 'C', phone: '12345' });
    const campaign = addCampaign(10, [1, 2, 3, 4]); // 4 was deleted

    const summary = await sendCampaign(campaign);

    expect(summary).toMatchObject({
      queued: 1, skipped: { noPhone: 2, alreadySent: 0, leadMissing: 1, optedOut: 0 }, deferred: 0, running: true, activeCampaignId: 10,
      limit: 250, usedLast24h: 0,
    });
    expect(posts()).toHaveLength(1);
    const form = posts()[0];
    expect(form.get('To')).toBe('whatsapp:+919876543210');
    expect(form.get('ContentSid')).toBe(SID);
    expect(form.get('ContentVariables')).toBe('{"1":"there","2":"₹850/kg"}');
    expect(fake.row(10, 2)).toMatchObject({ status: 'skipped', errorMessage: 'No valid phone', toNumber: null });
    expect(fake.row(10, 3)).toMatchObject({ status: 'skipped', errorMessage: 'No valid phone' });
    expect(fake.row(10, 4)).toBeUndefined(); // a missing lead writes no row
    expect(fake.row(10, 1)).toMatchObject({ toNumber: '+919876543210' });
  });

  test('the name is trimmed and newlines and tabs become spaces; normalizedPhone is used when present', async () => {
    fake.addLead({ id: 1, name: '  Ravi\nKumar\tTraders ', phone: 'x', normalizedPhone: '919876543210' });
    await sendCampaign(addCampaign(10, [1]));
    expect(JSON.parse(posts()[0].get('ContentVariables'))).toEqual({ 1: 'Ravi Kumar Traders', 2: '₹850/kg' });
  });

  test('a long run of spaces inside the name becomes one space (WhatsApp rejects 5 or more)', async () => {
    fake.addLead({ id: 1, name: 'Ravi      Traders', phone: '9876543210' });
    await sendCampaign(addCampaign(10, [1]));
    expect(JSON.parse(posts()[0].get('ContentVariables'))[1]).toBe('Ravi Traders');
  });

  test('a 10-digit phone is normalised to +91 and a number outside 6-9 is not valid', async () => {
    fake.addLead({ id: 1, name: 'A', phone: '09876543210' });
    fake.addLead({ id: 2, name: 'B', phone: '5876543210' });
    const summary = await sendCampaign(addCampaign(10, [1, 2]));
    expect(summary.queued).toBe(1);
    expect(summary.skipped.noPhone).toBe(1);
    expect(posts()[0].get('To')).toBe('whatsapp:+919876543210');
  });

  test('when nothing is queued the slot is released at once and nothing is active', async () => {
    fake.addLead({ id: 1, phone: null });
    expect(Svc.reserveSlot(10)).toBe(true);
    const summary = await Svc.startSend({ campaign: addCampaign(10, [1]), template, variables: { 2: 'x' }, cfg, userId: 9, mode: 'live' });
    expect(summary).toMatchObject({ queued: 0, running: false, activeCampaignId: null });
    expect(Svc.reserveSlot(11)).toBe(true); // slot is free again
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC6 no repeat by phone + SID', () => {
  test.each(['accepted', 'sent'])('a %s row in another campaign blocks the same number; Twilio is not called', async (status) => {
    addLead(1);
    fake.addRow({ campaignId: 10, leadId: 100, contentSid: SID, toNumber: phoneOf(1), status, twilioSid: 'SMold' });
    const summary = await sendCampaign(addCampaign(11, [1]));
    expect(summary.skipped.alreadySent).toBe(1);
    expect(summary.queued).toBe(0);
    expect(fake.row(11, 1)).toMatchObject({ status: 'skipped', errorMessage: 'Already sent' });
    expect(posts()).toHaveLength(0);
  });

  test('a plain failed row (21211) does not block', async () => {
    addLead(1);
    fake.addRow({ campaignId: 10, leadId: 100, contentSid: SID, toNumber: phoneOf(1), status: 'failed', errorCode: '21211' });
    const summary = await sendCampaign(addCampaign(11, [1]));
    expect(summary.queued).toBe(1);
    expect(posts()).toHaveLength(1);
  });

  test('a different Content SID does not block', async () => {
    addLead(1);
    fake.addRow({ campaignId: 10, leadId: 100, contentSid: OTHER_SID, toNumber: phoneOf(1), status: 'sent' });
    expect((await sendCampaign(addCampaign(11, [1]))).queued).toBe(1);
  });

  test('an unknown-outcome failure (TIMEOUT) in another campaign blocks the number', async () => {
    addLead(1);
    fake.addRow({ campaignId: 10, leadId: 100, contentSid: SID, toNumber: phoneOf(1), status: 'failed', errorCode: 'TIMEOUT' });
    const summary = await sendCampaign(addCampaign(11, [1]));
    expect(summary.skipped.alreadySent).toBe(1);
    expect(posts()).toHaveLength(0);
  });

  test('two leads in the same campaign with one phone: only the lower id is queued', async () => {
    fake.addLead({ id: 5, name: 'High', phone: '9876543210' });
    fake.addLead({ id: 3, name: 'Low', phone: '9876543210' });
    const summary = await sendCampaign(addCampaign(10, [5, 3]));
    expect(summary).toMatchObject({ queued: 1, skipped: { alreadySent: 1 } });
    expect(JSON.parse(posts()[0].get('ContentVariables'))[1]).toBe('Low');
    expect(fake.row(10, 5)).toMatchObject({ status: 'skipped', errorMessage: 'Already sent' });
    expect(fake.row(10, 3).status).toBe('sent');
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC7 pressing Send again', () => {
  test('a failed row is re-evaluated in place and a sent row is untouched; one new request', async () => {
    addLead(1);
    addLead(2);
    const failed = fake.addRow({
      campaignId: 10, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status: 'failed', errorCode: '21211',
      errorMessage: 'bad number', twilioSid: 'SMold', twilioStatus: 'undelivered',
    });
    const sent = fake.addRow({ campaignId: 10, leadId: 2, contentSid: SID, toNumber: phoneOf(2), status: 'sent', twilioSid: 'SMkeep' });
    const before = { ...sent };

    const summary = await sendCampaign(addCampaign(10, [1, 2]));

    expect(summary.queued).toBe(1);
    expect(summary.skipped.alreadySent).toBe(1);
    expect(posts()).toHaveLength(1);
    expect(fake.rows.filter((r) => r.campaignId === 10)).toHaveLength(2); // still one row per (campaign, lead, SID)
    expect(fake.row(10, 1).id).toBe(failed.id);
    expect(fake.row(10, 1)).toMatchObject({ status: 'sent', errorCode: null, errorMessage: null });
    expect(fake.row(10, 1).twilioSid).not.toBe('SMold');
    expect(fake.row(10, 2)).toEqual(before);
  });

  test('re-evaluation clears the old Twilio fields (here the row is deferred by a limit of 0)', async () => {
    addLead(1);
    fake.addRow({
      campaignId: 10, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status: 'failed', errorCode: '63016',
      errorMessage: 'old', twilioSid: 'SMold', twilioStatus: 'undelivered', sentAt: new Date(),
    });
    settings.lead_whatsapp_daily_limit = '0';
    await sendCampaign(addCampaign(10, [1]));
    expect(fake.row(10, 1)).toMatchObject({
      status: 'deferred', errorCode: null, errorMessage: 'Daily limit reached', twilioSid: null, twilioStatus: null, sentAt: null,
    });
  });

  test.each(['sending', 'accepted'])('a %s row is left alone and counted as already sent', async (status) => {
    addLead(1);
    fake.addRow({ campaignId: 10, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status, twilioSid: status === 'accepted' ? 'SMx' : null });
    const summary = await sendCampaign(addCampaign(10, [1]));
    expect(summary.skipped.alreadySent).toBe(1);
    expect(posts()).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC8 confirmation of a delivered message', () => {
  test('accepted then delivered: row sent, waSent = 1, New becomes Contacted, Interested stays, sentIds updated', async () => {
    fake.addLead({ id: 1, name: 'New lead', phone: '9876543201', status: 'New' });
    fake.addLead({ id: 2, name: 'Warm lead', phone: '9876543202', status: 'Interested' });
    await sendCampaign(addCampaign(10, [1, 2]));

    expect(gets().length).toBeGreaterThanOrEqual(2);
    expect(fake.row(10, 1).status).toBe('sent');
    expect(fake.leads.get(1)).toMatchObject({ waSent: 1, status: 'Contacted' });
    expect(fake.leads.get(2)).toMatchObject({ waSent: 1, status: 'Interested' });
    expect(fake.sentIds.get(10).sort()).toEqual([1, 2]);
  });

  test.each(['sent', 'delivered', 'read', 'partially_delivered'])('Twilio status %s counts as sent', async (st) => {
    addLead(1);
    statusImpl = async () => reply(200, { status: st });
    await sendCampaign(addCampaign(10, [1]));
    expect(fake.row(10, 1)).toMatchObject({ status: 'sent', twilioStatus: st });
  });

  test('a status that is not final keeps polling until it is', async () => {
    addLead(1);
    const answers = ['queued', 'sending', 'delivered'];
    statusImpl = async () => reply(200, { status: answers.shift() });
    await sendCampaign(addCampaign(10, [1]));
    expect(gets()).toHaveLength(3);
    expect(fake.row(10, 1).status).toBe('sent');
  });

  test('a failed status GET is retried at the next interval', async () => {
    addLead(1);
    let n = 0;
    statusImpl = async () => (++n === 1 ? reply(503, 'down') : reply(200, { status: 'delivered' }));
    await sendCampaign(addCampaign(10, [1]));
    expect(gets()).toHaveLength(2);
    expect(fake.row(10, 1).status).toBe('sent');
  });

  test('when no final status arrives before the window ends the row resolves as unconfirmed sent', async () => {
    addLead(1);
    process.env.LEAD_WA_STATUS_TIMEOUT_MS = '30';
    statusImpl = async () => reply(200, { status: 'queued' });
    try {
      await sendCampaign(addCampaign(10, [1]));
    } finally {
      process.env.LEAD_WA_STATUS_TIMEOUT_MS = '60000';
    }
    expect(fake.row(10, 1)).toMatchObject({ status: 'sent', twilioStatus: 'queued' });
    expect(fake.leads.get(1).waSent).toBe(1);
  });
});

describe('AC8 confirm transaction SQL (real model, mocked database)', () => {
  let conn;
  beforeEach(() => {
    conn = {
      beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn(),
      query: jest.fn(async (sql) => (/^SELECT sentIds/.test(sql) ? [[{ sentIds: '[7]' }]] : [{ affectedRows: 1 }])),
    };
    promisePool.getConnection.mockResolvedValue(conn);
  });
  const sqls = () => conn.query.mock.calls.map((c) => c[0].replace(/\s+/g, ' ').trim());

  test('one transaction: row sent, waSent, New-only Contacted, sentIds read FOR UPDATE then written', async () => {
    await RealMsg.confirmSent({ id: 5, leadId: 2, campaignId: 10 }, 'delivered');

    expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledTimes(1);
    const s = sqls();
    expect(s[0]).toMatch(/UPDATE lead_whatsapp_messages SET status = 'sent'.*WHERE id = \? AND status = 'accepted'/);
    expect(s[1]).toBe('UPDATE leads SET waSent = 1 WHERE id = ?');
    expect(s[2]).toBe(`UPDATE leads SET status = 'Contacted' WHERE id = ? AND status = 'New'`);
    expect(s[3]).toBe('SELECT sentIds FROM lead_campaigns WHERE id = ? FOR UPDATE');
    expect(s[4]).toBe('UPDATE lead_campaigns SET sentIds = ? WHERE id = ?');
    expect(conn.query.mock.calls[4][1]).toEqual(['[7,2]', 10]);
    expect(promisePool.query).not.toHaveBeenCalled(); // nothing outside the transaction
  });

  test('a campaign that is gone updates 0 rows but the message is still committed as sent', async () => {
    conn.query.mockImplementation(async (sql) => (/^SELECT sentIds/.test(sql) ? [[]] : [{ affectedRows: 1 }]));
    await RealMsg.confirmSent({ id: 5, leadId: 2, campaignId: 10 }, 'delivered');
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(sqls().some((q) => /^UPDATE lead_campaigns/.test(q))).toBe(false);
  });

  test('a row that is no longer accepted rolls back and changes nothing else', async () => {
    conn.query.mockResolvedValueOnce([{ affectedRows: 0 }]);
    expect(await RealMsg.confirmSent({ id: 5, leadId: 2, campaignId: 10 }, 'delivered')).toBe(false);
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
    expect(sqls()).toHaveLength(1);
  });

  test('an error rolls the whole transaction back and releases the connection', async () => {
    conn.query.mockRejectedValueOnce(new Error('boom'));
    await expect(RealMsg.confirmSent({ id: 5, leadId: 2, campaignId: 10 }, 'delivered')).rejects.toThrow('boom');
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  test('click-to-chat markSent uses the same locked read and write', async () => {
    const { LeadCampaign: RealCampaign } = jest.requireActual('../src/models/LeadCampaign.model');
    promisePool.query.mockResolvedValue([[{ id: 10, contactIds: '[]', sentIds: '[7,2]' }]]);
    await RealCampaign.markSent(10, 2);
    expect(sqls()[0]).toBe('SELECT sentIds FROM lead_campaigns WHERE id = ? FOR UPDATE');
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC9 asynchronous undelivered', () => {
  test('63016 makes the row failed with the code; the lead is unchanged and the number is not blocked; Retry re-queues it', async () => {
    fake.addLead({ id: 1, name: 'A', phone: '9876543201', status: 'New' });
    const campaign = addCampaign(10, [1]);
    statusImpl = async () => reply(200, { status: 'undelivered', error_code: 63016, error_message: 'Outside the 24h window' });

    await sendCampaign(campaign);

    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: '63016', errorMessage: 'Outside the 24h window', twilioStatus: 'undelivered' });
    expect(fake.leads.get(1)).toMatchObject({ waSent: 0, status: 'New' });
    expect(fake.sentIds.get(10)).toBeUndefined();
    expect(await fake.getBlockedKeys([phoneOf(1)], [SID])).toEqual(new Set());

    statusImpl = async () => reply(200, { status: 'delivered' });
    const retry = await retryCampaign(campaign);
    expect(retry.queued).toBe(1);
    expect(posts()).toHaveLength(2);
    expect(fake.row(10, 1).status).toBe('sent');
  });

  test.each(['failed', 'canceled'])('Twilio status %s also fails the row', async (st) => {
    addLead(1);
    statusImpl = async () => reply(200, { status: st, error_code: null });
    await sendCampaign(addCampaign(10, [1]));
    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: st.toUpperCase() });
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC10 run behaviour on send failures', () => {
  test('a synchronous 21211 fails that row (retryable) and the run continues with the next lead', async () => {
    addLead(1);
    addLead(2);
    let n = 0;
    sendImpl = async () => (++n === 1 ? reply(400, { code: 21211, message: 'Invalid To number' }) : reply(201, { sid: 'SM2', status: 'queued' }));
    const campaign = addCampaign(10, [1, 2]);
    await sendCampaign(campaign);

    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: '21211', errorMessage: 'Invalid To number' });
    expect(fake.row(10, 2).status).toBe('sent');
    expect(posts()).toHaveLength(2);
    // retryable
    sendImpl = async () => reply(201, { sid: 'SM3', status: 'queued' });
    expect((await retryCampaign(campaign)).queued).toBe(1);
    expect(fake.row(10, 1).status).toBe('sent');
  });

  const timeoutError = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e; };
  test.each([
    ['TIMEOUT', async () => { throw timeoutError(); }],
    ['HTTP_502', async () => reply(502, '<html>Bad gateway</html>')],
    ['HTTP_201', async () => reply(201, '{"sid":"SM')], // accepted, but the body was cut off
  ])('%s is an unknown outcome: the run continues and neither Send nor Retry ever resends that number', async (code, bad) => {
    addLead(1);
    addLead(2);
    const campaign = addCampaign(10, [1, 2]);
    let n = 0;
    sendImpl = async () => (++n === 1 ? bad() : reply(201, { sid: 'SM9', status: 'queued' }));

    await sendCampaign(campaign);

    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: code });
    expect(fake.row(10, 2).status).toBe('sent'); // the run continued
    expect(posts()).toHaveLength(2);

    // Send again: the unknown row counts as already sent
    const again = await sendCampaign(campaign);
    expect(again.skipped.alreadySent).toBe(2);
    expect(again.queued).toBe(0);
    // Retry: unknown rows are excluded
    const retry = await retryCampaign(campaign);
    expect(retry.queued).toBe(0);
    // and another campaign's lead with the same number is blocked too
    const other = await sendCampaign(addCampaign(11, [1]));
    expect(other.skipped.alreadySent).toBe(1);
    expect(posts()).toHaveLength(2); // never resent
  });

  test('a network error after dispatch is also an unknown outcome; before dispatch it is retryable', async () => {
    addLead(1);
    addLead(2);
    const after = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const before = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const errors = [after, before];
    sendImpl = async () => { throw errors.shift(); };
    const campaign = addCampaign(10, [1, 2]);
    await sendCampaign(campaign);
    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: 'NETWORK_AFTER_DISPATCH' });
    expect(fake.row(10, 2)).toMatchObject({ status: 'failed', errorCode: 'NETWORK_BEFORE_DISPATCH' });
    sendImpl = async () => reply(201, { sid: 'SM1', status: 'queued' });
    const retry = await retryCampaign(campaign);
    expect(retry.queued).toBe(1); // only the before-dispatch row
    expect(fake.row(10, 2).status).toBe('sent');
    expect(fake.row(10, 1).errorCode).toBe('NETWORK_AFTER_DISPATCH');
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC11 stop conditions', () => {
  test('401 / 20003 on the first row fails all 3 rows with the auth error after exactly one request', async () => {
    [1, 2, 3].forEach((id) => addLead(id));
    sendImpl = async () => reply(401, { code: 20003, message: 'Authenticate' });
    const summary = await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(summary.queued).toBe(3);
    expect(posts()).toHaveLength(1);
    for (const id of [1, 2, 3]) {
      expect(fake.row(10, id)).toMatchObject({ status: 'failed', errorCode: '20003', errorMessage: 'Authenticate' });
    }
    expect(fake.row(10, 1).sentAt).toBeNull();
  });

  test('429 / 20429 defers the current and remaining rows with "Twilio rate limit"', async () => {
    [1, 2, 3].forEach((id) => addLead(id));
    sendImpl = async () => reply(429, { code: 20429, message: 'Too many requests' });
    await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(posts()).toHaveLength(1);
    for (const id of [1, 2, 3]) {
      expect(fake.row(10, id)).toMatchObject({ status: 'deferred', errorMessage: 'Twilio rate limit' });
    }
  });

  test('rows accepted before a 429 are still status-checked and confirmed', async () => {
    [1, 2, 3].forEach((id) => addLead(id));
    let n = 0;
    sendImpl = async () => (++n === 1 ? reply(201, { sid: 'SM1', status: 'queued' }) : reply(429, { code: 20429, message: 'slow down' }));
    await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(fake.row(10, 1).status).toBe('sent');
    expect(fake.row(10, 2).status).toBe('deferred');
    expect(fake.row(10, 3).status).toBe('deferred');
  });

  test.each([
    [21655, 'The ContentSid is Invalid'], [63007, 'Could not find a Channel with the specified From address'],
  ])('setup error %i stops after one request: that row fails, the rest are deferred, and one attempt is used', async (code, message) => {
    [1, 2, 3].forEach((id) => addLead(id));
    const campaign = addCampaign(10, [1, 2, 3]);
    sendImpl = async () => reply(400, { code, message });
    await sendCampaign(campaign);
    expect(posts()).toHaveLength(1);
    expect(fake.attempts).toHaveLength(1);
    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: String(code), errorMessage: message });
    for (const id of [2, 3]) {
      expect(fake.row(10, id)).toMatchObject({ status: 'deferred', errorMessage: `Stopped after Twilio error ${code}` });
    }
    // once the setting is fixed, Retry reaches everyone
    sendImpl = async () => reply(201, { sid: `SM${++sidCounter}`, status: 'queued' });
    expect((await retryCampaign(campaign)).queued).toBe(3);
  });

  test('a setup error reported later by the status check also stops the run', async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8];
    ids.forEach((id) => addLead(id));
    process.env.LEAD_WA_SEND_INTERVAL_MS = '60';
    try {
      statusImpl = async () => reply(200, { status: 'failed', error_code: 63112, error_message: 'Account disabled' });
      await sendCampaign(addCampaign(10, ids));
    } finally { process.env.LEAD_WA_SEND_INTERVAL_MS = '0'; }
    expect(posts().length).toBeLessThan(8);
    expect(fake.row(10, 1)).toMatchObject({ status: 'failed', errorCode: '63112' });
    expect(fake.row(10, 8)).toMatchObject({ status: 'deferred', errorMessage: 'Stopped after Twilio error 63112' });
  });

  test.each([
    ['HTTP_502', () => reply(502, 'down')], ['21656', () => reply(400, { code: 21656, message: 'Bad variables' })],
  ])('5 identical failures in a row (%s) stop the run and defer the rest', async (code, bad) => {
    const ids = [1, 2, 3, 4, 5, 6, 7];
    ids.forEach((id) => addLead(id));
    sendImpl = async () => bad();
    await sendCampaign(addCampaign(10, ids));
    expect(posts()).toHaveLength(5);
    expect(fake.row(10, 5)).toMatchObject({ status: 'failed', errorCode: code });
    expect(fake.row(10, 6)).toMatchObject({ status: 'deferred', errorMessage: `Stopped after Twilio error ${code}` });
  });

  test('a success in between resets the count', async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    ids.forEach((id) => addLead(id));
    let n = 0;
    sendImpl = async () => (++n === 5 ? reply(201, { sid: 'SMok', status: 'queued' }) : reply(502, 'down'));
    await sendCampaign(addCampaign(10, ids));
    expect(posts()).toHaveLength(9);
  });

  test('bad phone numbers (21211) never stop the run, however many there are in a row', async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7];
    ids.forEach((id) => addLead(id));
    sendImpl = async () => reply(400, { code: 21211, message: 'Invalid To number' });
    await sendCampaign(addCampaign(10, ids));
    expect(posts()).toHaveLength(7);
  });
});

// ------------------------------------------------------------------------------------------------
describe('saving an accepted message', () => {
  const realMarkAccepted = fake.markAccepted;
  afterEach(() => { fake.markAccepted = realMarkAccepted; });

  test('a short database error is retried, so the SID is kept and the run continues', async () => {
    addLead(1);
    addLead(2);
    let n = 0;
    fake.markAccepted = async (...args) => {
      if (++n <= 2) throw new Error('Connection lost');
      return realMarkAccepted(...args);
    };
    await sendCampaign(addCampaign(10, [1, 2]));
    expect(fake.row(10, 1)).toMatchObject({ status: 'sent', twilioSid: 'SM1' });
    expect(fake.row(10, 2).status).toBe('sent');
    expect(posts()).toHaveLength(2); // the message itself is never sent twice
  });

  test('if it still fails, the row id and SID are logged and the rest are deferred', async () => {
    addLead(1);
    addLead(2);
    fake.markAccepted = async () => { throw new Error('Connection lost'); };
    await sendCampaign(addCampaign(10, [1, 2]));
    const logged = logger.error.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).toContain(`message ${fake.row(10, 1).id}`);
    expect(logged).toContain('SM1');
    expect(fake.row(10, 1).status).toBe('sending'); // the next run marks it UNKNOWN_OUTCOME
    expect(fake.row(10, 2).status).toBe('deferred');
    expect(posts()).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC12 limit maths', () => {
  const seed = () => {
    settings.lead_whatsapp_daily_limit = '3';
    // attempts at -1 h (that message later failed 63016), -2 h (sent) and -25 h (outside the window)
    fake.attempts.push(Date.now() - 1 * HOUR, Date.now() - 2 * HOUR, Date.now() - 25 * HOUR);
  };

  test('limit 3 with 2 attempts in the last 24 h: queued 1, deferred 2, exactly one Twilio send', async () => {
    seed();
    [1, 2, 3].forEach((id) => addLead(id));
    const summary = await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(summary).toMatchObject({ queued: 1, deferred: 2, limit: 3, usedLast24h: 2 });
    expect(posts()).toHaveLength(1);
    expect(fake.row(10, 1).status).toBe('sent');
    expect(fake.row(10, 2)).toMatchObject({ status: 'deferred', errorMessage: 'Daily limit reached' });
    expect(fake.row(10, 3)).toMatchObject({ status: 'deferred', errorMessage: 'Daily limit reached' });
  });

  test('limit 0 pauses sending: everything is deferred and Twilio is not called', async () => {
    settings.lead_whatsapp_daily_limit = '0';
    [1, 2, 3].forEach((id) => addLead(id));
    const summary = await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(summary).toMatchObject({ queued: 0, deferred: 3, limit: 0 });
    expect(posts()).toHaveLength(0);
  });

  test.each(['abc', '-1', '2.5', ''])('an invalid limit (%p) falls back to 250', async (bad) => {
    settings.lead_whatsapp_daily_limit = bad;
    addLead(1);
    expect((await sendCampaign(addCampaign(10, [1]))).limit).toBe(250);
  });

  test('the limit is re-checked before each send; when reached the rest are deferred', async () => {
    settings.lead_whatsapp_daily_limit = '2';
    [1, 2, 3].forEach((id) => addLead(id));
    let n = 0;
    sendImpl = async () => {
      if (++n === 1) fake.attempts.push(Date.now()); // another source used up the headroom
      return reply(201, { sid: `SM${n}`, status: 'queued' });
    };
    await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(posts()).toHaveLength(1);
    expect(fake.row(10, 2)).toMatchObject({ status: 'deferred', errorMessage: 'Daily limit reached' });
    expect(fake.row(10, 3)).toMatchObject({ status: 'deferred', errorMessage: 'Daily limit reached' });
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC14 run start sweeps', () => {
  const crashed = () => {
    addLead(1);
    addLead(2);
    fake.addRow({ campaignId: 5, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status: 'sending' });
    fake.addRow({ campaignId: 5, leadId: 2, contentSid: SID, toNumber: phoneOf(2), status: 'queued' });
    return addCampaign(5, [1, 2]);
  };

  test('Retry: the sending row becomes failed UNKNOWN_OUTCOME and is not resent; the queued row is deferred, then sent', async () => {
    const campaign = crashed();
    const summary = await retryCampaign(campaign);
    expect(fake.row(5, 1)).toMatchObject({ status: 'failed', errorCode: 'UNKNOWN_OUTCOME' });
    expect(fake.row(5, 1).errorMessage).toMatch(/check the Twilio console/);
    expect(summary.queued).toBe(1); // the row just deferred by run start
    expect(posts()).toHaveLength(1);
    expect(posts()[0].get('To')).toBe(`whatsapp:${phoneOf(2)}`);
    expect(fake.row(5, 2).status).toBe('sent');
  });

  test('pressing Send again never resends the unknown row either', async () => {
    const campaign = crashed();
    const summary = await sendCampaign(campaign);
    expect(summary.skipped.alreadySent).toBe(1);
    expect(posts().map((f) => f.get('To'))).toEqual([`whatsapp:${phoneOf(2)}`]);
    expect(fake.row(5, 1)).toMatchObject({ status: 'failed', errorCode: 'UNKNOWN_OUTCOME' });
  });

  test('the sweep applies to every campaign, not just the one being sent', async () => {
    addLead(1);
    fake.addRow({ campaignId: 99, leadId: 7, contentSid: SID, toNumber: '+919000000000', status: 'queued' });
    fake.addRow({ campaignId: 98, leadId: 8, contentSid: SID, toNumber: '+919000000001', status: 'sending' });
    await sendCampaign(addCampaign(5, [1]));
    expect(fake.row(99, 7)).toMatchObject({ status: 'deferred', errorMessage: 'Interrupted before send' });
    expect(fake.row(98, 8)).toMatchObject({ status: 'failed', errorCode: 'UNKNOWN_OUTCOME' });
  });

  test('Retry with nothing to retry still starts a job for an old accepted row, which resolves to the polled status', async () => {
    addLead(1);
    fake.addRow({
      campaignId: 5, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status: 'accepted', twilioSid: 'SMold',
      sentAt: new Date(Date.now() - 2 * HOUR),
    });
    statusImpl = async () => reply(200, { status: 'undelivered', error_code: 63016, error_message: 'nope' });

    expect(Svc.reserveSlot(5)).toBe(true);
    const summary = await Svc.startRetry({ campaign: addCampaign(5, [1]), cfg, userId: 9, mode: 'live' });
    expect(summary).toMatchObject({ queued: 0, running: false, activeCampaignId: 5 }); // job holds the slot
    expect(Svc.getRunState(5)).toEqual({ running: false, activeCampaignId: 5 });
    expect(Svc.getRunState(6)).toEqual({ running: false, activeCampaignId: 5 });
    await Svc.waitForIdle();

    expect(gets()).toEqual([expect.stringContaining('/Messages/SMold.json')]);
    expect(posts()).toHaveLength(0);
    expect(fake.row(5, 1)).toMatchObject({ status: 'failed', errorCode: '63016' }); // not "sent by timeout"
    expect(Svc.getRunState(5)).toEqual({ running: false, activeCampaignId: null });
  });

  test('an old accepted row is always polled at least once, even when the window is already over', async () => {
    addLead(1);
    fake.addRow({ campaignId: 5, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status: 'accepted', twilioSid: 'SMold' });
    statusImpl = async () => reply(200, { status: 'queued' });
    process.env.LEAD_WA_STATUS_TIMEOUT_MS = '0';
    try {
      await retryCampaign(addCampaign(5, [1]));
    } finally {
      process.env.LEAD_WA_STATUS_TIMEOUT_MS = '60000';
    }
    expect(gets()).toHaveLength(1);
    expect(fake.row(5, 1)).toMatchObject({ status: 'sent', twilioStatus: 'queued' });
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC15 Retry selection', () => {
  test('only 21211 and deferred rows are re-queued with their stored SID and variables; the rest are untouched', async () => {
    [1, 2, 3, 4, 5].forEach((id) => addLead(id));
    const stored = (id) => `{"1":"Stored ${id}","2":"stored value"}`;
    const mk = (leadId, over) => fake.addRow({ campaignId: 10, leadId, contentSid: OTHER_SID, contentVariables: stored(leadId), toNumber: phoneOf(leadId), ...over });
    mk(1, { status: 'failed', errorCode: '21211' });
    mk(2, { status: 'failed', errorCode: 'TIMEOUT' });
    mk(3, { status: 'deferred', errorMessage: 'Daily limit reached' });
    mk(4, { status: 'sent', twilioSid: 'SM4' });
    mk(5, { status: 'skipped', errorMessage: 'Already sent' });
    const untouched = [2, 4, 5].map((id) => ({ ...fake.row(10, id) }));

    const summary = await retryCampaign(addCampaign(10, [1, 2, 3, 4, 5]));

    expect(summary.queued).toBe(2);
    expect(posts().map((f) => f.get('To')).sort()).toEqual([`whatsapp:${phoneOf(1)}`, `whatsapp:${phoneOf(3)}`]);
    for (const form of posts()) {
      expect(form.get('ContentSid')).toBe(OTHER_SID);
      expect(form.get('ContentVariables')).toMatch(/^\{"1":"Stored \d","2":"stored value"\}$/);
    }
    expect([2, 4, 5].map((id) => fake.row(10, id))).toEqual(untouched);
    expect(fake.row(10, 1).status).toBe('sent');
    expect(fake.row(10, 3).status).toBe('sent');
  });

  test('retry applies the enqueue rules: the limit, a deleted lead, and a number already reached', async () => {
    [1, 2, 3].forEach((id) => addLead(id));
    fake.leads.delete(3); // lead 3 was deleted since
    fake.addRow({ campaignId: 10, leadId: 1, contentSid: SID, toNumber: phoneOf(1), status: 'failed', errorCode: '21211' });
    fake.addRow({ campaignId: 10, leadId: 2, contentSid: SID, toNumber: phoneOf(2), status: 'deferred' });
    fake.addRow({ campaignId: 10, leadId: 3, contentSid: SID, toNumber: phoneOf(3), status: 'deferred' });
    fake.addRow({ campaignId: 77, leadId: 200, contentSid: SID, toNumber: phoneOf(2), status: 'sent' }); // lead 2's number was reached elsewhere
    const summary = await retryCampaign(addCampaign(10, [1, 2, 3]));
    expect(summary).toMatchObject({ queued: 1, skipped: { alreadySent: 1, leadMissing: 1 } });
    expect(fake.row(10, 3)).toMatchObject({ status: 'skipped', errorMessage: 'Lead deleted' });
    expect(fake.row(10, 2)).toMatchObject({ status: 'skipped', errorMessage: 'Already sent' });
  });

  test('nothing to retry: zeros, and the slot is released', async () => {
    expect(Svc.reserveSlot(10)).toBe(true);
    const summary = await Svc.startRetry({ campaign: addCampaign(10, []), cfg, userId: 9, mode: 'live' });
    expect(summary).toMatchObject({ queued: 0, deferred: 0, skipped: { noPhone: 0, alreadySent: 0, leadMissing: 0, optedOut: 0 }, running: false, activeCampaignId: null });
    expect(Svc.reserveSlot(11)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC16 deletions mid-run', () => {
  test('campaign deleted mid-run: the remaining rows are skipped and nothing more is sent; the accepted row is still committed as sent', async () => {
    [1, 2, 3].forEach((id) => addLead(id));
    sendImpl = async () => {
      campaigns.delete(10);
      return reply(201, { sid: 'SM1', status: 'queued' });
    };
    await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(posts()).toHaveLength(1);
    expect(fake.row(10, 1).status).toBe('sent'); // confirmed after the deletion
    expect(fake.row(10, 2)).toMatchObject({ status: 'skipped', errorMessage: 'Campaign deleted' });
    expect(fake.row(10, 3)).toMatchObject({ status: 'skipped', errorMessage: 'Campaign deleted' });
  });

  test('a lead deleted mid-run: that row is skipped and not sent, the others still go out', async () => {
    [1, 2, 3].forEach((id) => addLead(id));
    sendImpl = async () => {
      fake.leads.delete(2);
      return reply(201, { sid: `SM${++sidCounter}`, status: 'queued' });
    };
    await sendCampaign(addCampaign(10, [1, 2, 3]));
    expect(posts()).toHaveLength(2);
    expect(fake.row(10, 2)).toMatchObject({ status: 'skipped', errorMessage: 'Lead deleted' });
    expect(fake.row(10, 3).status).toBe('sent');
  });

  test('a lead deleted after its message was accepted: the row is still committed as sent', async () => {
    addLead(1);
    sendImpl = async () => {
      fake.leads.delete(1);
      return reply(201, { sid: 'SM1', status: 'queued' });
    };
    await sendCampaign(addCampaign(10, [1]));
    expect(fake.row(10, 1).status).toBe('sent');
  });
});

// ------------------------------------------------------------------------------------------------
describe('slot', () => {
  test('only one run at a time, released when the job ends', async () => {
    expect(Svc.reserveSlot(1)).toBe(true);
    expect(Svc.reserveSlot(2)).toBe(false);
    Svc.releaseSlot();
    expect(Svc.reserveSlot(2)).toBe(true);
  });

  test('the slot is released when enqueue throws', async () => {
    jest.spyOn(fake, 'upsertMany').mockRejectedValueOnce(new Error('db down'));
    addLead(1);
    expect(Svc.reserveSlot(10)).toBe(true);
    await expect(Svc.startSend({ campaign: addCampaign(10, [1]), template, variables: { 2: 'x' }, cfg, userId: 9, mode: 'live' })).rejects.toThrow('db down');
    expect(Svc.reserveSlot(11)).toBe(true);
  });
});

describe('validateVariables', () => {
  const content = 'Hello {{1}}, W240 at {{2}}';
  test.each([
    [{ 1: 'x' }, '{{1}} is always the lead name'],
    [{}, 'Missing value for {{2}}'],
    [undefined, 'Missing value for {{2}}'],
    [{ 2: 'a\nb' }, 'Value for {{2}} is invalid'],
    [{ 2: 'a\tb' }, 'Value for {{2}} is invalid'],
    [{ 2: '' }, 'Value for {{2}} is invalid'],
    [{ 2: 'x'.repeat(201) }, 'Value for {{2}} is invalid'],
    [{ 2: 'a     b' }, 'Value for {{2}} is invalid'],
    [{ 2: 5 }, 'Value for {{2}} is invalid'],
    [{ '02': 'x' }, '{{02}} is not in this template'],
    [{ 2: 'ok', 3: 'y' }, '{{3}} is not in this template'],
    [[], 'variables must be an object'],
    ['x', 'variables must be an object'],
    [null, 'variables must be an object'],
  ])('%j gives %s', (vars, message) => {
    expect(Svc.validateVariables(content, vars)).toEqual({ error: message });
  });

  test('accepts a complete set, including a 4-space run and exactly 200 characters', () => {
    expect(Svc.validateVariables(content, { 2: `${'x'.repeat(196)}    ` })).toHaveProperty('variables');
    expect(Svc.validateVariables('Hi {{1}}', undefined)).toEqual({ variables: {} });
    expect(Svc.validateVariables('Hi {{1}} {{2}} {{10}}', { 2: 'a', 10: 'b' })).toHaveProperty('variables');
  });
});

// ------------------------------------------------------------------------------------------------
describe('real model SQL (mocked database)', () => {
  const flat = (sql) => sql.replace(/\s+/g, ' ');

  test('upsert: VALUES() form, guard on every column, errorCode then status assigned last, no AS new alias', async () => {
    promisePool.query.mockResolvedValue([{ affectedRows: 1 }]);
    await RealMsg.upsertMany([{
      leadId: 1, campaignId: 2, templateId: 3, contentSid: SID, contentVariables: '{}', toNumber: '+919876543210',
      status: 'queued', errorMessage: null, createdBy: 9,
    }]);
    const [sql, params] = promisePool.query.mock.calls[0];
    const q = flat(sql);
    expect(q).toContain('INSERT INTO lead_whatsapp_messages');
    expect(q).toContain('ON DUPLICATE KEY UPDATE');
    expect(q).toContain('VALUES(templateId)');
    expect(q).not.toMatch(/\bAS new\b/i);
    expect(q).toContain(`status IN ('failed', 'deferred', 'skipped')`);
    expect(q).toContain(`COALESCE(errorCode, '') NOT IN ('UNKNOWN_OUTCOME', 'TIMEOUT', 'NETWORK_AFTER_DISPATCH')`);
    expect(q).toContain(`COALESCE(errorCode, '') NOT REGEXP '^HTTP_[25][0-9][0-9]$'`);
    const assigned = [...q.slice(q.indexOf('ON DUPLICATE KEY UPDATE')).matchAll(/(?:^|, )(\w+) = IF\(/g)].map((m) => m[1]);
    expect(assigned.slice(-2)).toEqual(['errorCode', 'status']);
    expect(assigned).toEqual(expect.arrayContaining(['twilioSid', 'twilioStatus', 'errorMessage', 'sentAt']));
    expect(params).toEqual([[[1, 2, 3, SID, '{}', '+919876543210', 'queued', null, 9]]]);
  });

  test('the 24 h window counts attempts in SQL', async () => {
    promisePool.query.mockResolvedValue([[{ used: 2 }]]);
    expect(await RealMsg.getUsedLast24h()).toBe(2);
    expect(flat(promisePool.query.mock.calls[0][0])).toBe('SELECT COUNT(*) AS used FROM lead_whatsapp_attempts WHERE attemptedAt >= NOW() - INTERVAL 24 HOUR');
  });

  test('before the Twilio call: sending + attempt row in one transaction; a row no longer queued writes nothing', async () => {
    const conn = { beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn(), query: jest.fn().mockResolvedValue([{ affectedRows: 1 }]) };
    promisePool.getConnection.mockResolvedValue(conn);
    expect(await RealMsg.markSending(5)).toBe(true);
    expect(flat(conn.query.mock.calls[0][0])).toContain(`SET status = 'sending' WHERE id = ? AND status = 'queued'`);
    expect(conn.query.mock.calls[1][0]).toBe('INSERT INTO lead_whatsapp_attempts (messageId) VALUES (?)');
    expect(conn.commit).toHaveBeenCalledTimes(1);

    conn.query.mockReset().mockResolvedValue([{ affectedRows: 0 }]);
    conn.commit.mockClear();
    expect(await RealMsg.markSending(5)).toBe(false);
    expect(conn.query).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalled();
  });

  test('phone block query covers accepted, sent and unknown-outcome failures in any campaign', async () => {
    promisePool.query.mockResolvedValue([[{ toNumber: '+919876543210', contentSid: SID }]]);
    const keys = await RealMsg.getBlockedKeys(['+919876543210'], [SID]);
    expect(keys.has(`+919876543210|${SID}`)).toBe(true);
    const q = flat(promisePool.query.mock.calls[0][0]);
    expect(q).toContain(`status IN ('accepted', 'sent')`);
    expect(q).toContain(`status = 'failed' AND (errorCode IN ('UNKNOWN_OUTCOME', 'TIMEOUT', 'NETWORK_AFTER_DISPATCH') OR errorCode REGEXP '^HTTP_[25][0-9][0-9]$')`);
    expect(q).not.toContain('campaignId'); // any campaign
  });

  test('run-start sweeps', async () => {
    promisePool.query.mockResolvedValue([{ affectedRows: 0 }]);
    await RealMsg.sweepQueued();
    await RealMsg.sweepSending();
    expect(flat(promisePool.query.mock.calls[0][0])).toContain(`SET status = 'deferred'`);
    expect(promisePool.query.mock.calls[0][1]).toEqual(['Interrupted before send']);
    expect(flat(promisePool.query.mock.calls[1][0])).toContain(`status = 'failed', errorCode = 'UNKNOWN_OUTCOME'`);
  });

  test('progress joins leads so a deleted lead gives leadName null', async () => {
    promisePool.query
      .mockResolvedValueOnce([[{ status: 'sent', n: 2 }]])
      .mockResolvedValueOnce([[{ id: 1, leadId: 4, leadName: null, status: 'sent' }]]);
    const out = await RealMsg.getProgress(10);
    expect(flat(promisePool.query.mock.calls[1][0])).toContain('LEFT JOIN leads l ON l.id = m.leadId');
    expect(flat(promisePool.query.mock.calls[1][0])).toMatch(/ORDER BY CASE .* END, m\.id DESC LIMIT 1000/);
    expect(out.counts).toEqual({ queued: 0, sending: 0, accepted: 0, sent: 2, failed: 0, skipped: 0, deferred: 0 });
    expect(out.messages[0].leadName).toBeNull();
  });

  test.each([
    ['UNKNOWN_OUTCOME', true], ['TIMEOUT', true], ['NETWORK_AFTER_DISPATCH', true],
    ['HTTP_500', true], ['HTTP_502', true], ['HTTP_599', true], ['HTTP_200', true], ['HTTP_201', true],
    ['NETWORK_BEFORE_DISPATCH', false], ['HTTP_404', false], ['HTTP_5', false], ['21211', false], ['20003', false],
    ['63016', false], [null, false], [undefined, false],
  ])('isUnknownCode(%p) is %p (the JS twin of the SQL guard)', (code, expected) => {
    expect(RealMsg.isUnknownCode(code)).toBe(expected);
  });

  test('errorMessage is truncated to 500 characters', async () => {
    promisePool.query.mockResolvedValue([{ affectedRows: 1 }]);
    await RealMsg.markFailed(1, '21211', 'x'.repeat(900));
    expect(promisePool.query.mock.calls[0][1][1]).toHaveLength(500);
  });
});
