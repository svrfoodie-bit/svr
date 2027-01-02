process.env.JWT_SECRET = 'route-test-secret';
process.env.LEAD_WA_SEND_INTERVAL_MS = '0';
process.env.LEAD_WA_STATUS_DELAY_MS = '0';
process.env.LEAD_WA_STATUS_TIMEOUT_MS = '60000';

jest.mock('../src/config/database', () => ({
  promisePool: { query: jest.fn(), getConnection: jest.fn() },
  pool: {},
}));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The new model layer is mocked, as the spec's test plan says; the service is the real one (AC13).
jest.mock('../src/models/LeadWhatsAppMessage.model', () => require('./helpers/fakeLeadWhatsAppMessage'));
jest.mock('../src/models/WhatsAppInbox.model', () => ({ getOptedOut: jest.fn(async () => new Set()) })); // nobody replied STOP
jest.mock('../src/models/AutomationSettings.model', () => ({ get: jest.fn(), getAll: jest.fn() }));
jest.mock('../src/models/LeadCampaign.model', () => ({
  LeadCampaign: { getById: jest.fn(), getAll: jest.fn(), create: jest.fn(), markSent: jest.fn(), delete: jest.fn() },
  LeadTemplate: { getById: jest.fn(), getAll: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const AutomationSettings = require('../src/models/AutomationSettings.model');
const { LeadCampaign, LeadTemplate } = require('../src/models/LeadCampaign.model');
const fake = require('./helpers/fakeLeadWhatsAppMessage');
const Svc = require('../src/services/leadWhatsApp.service');
const businessRoutes = require('../src/routes/business.routes');
const { errorHandler } = require('../src/middleware/errorHandler');

const SID = `HX${'a'.repeat(32)}`;
const app = express();
app.use(express.json());
app.use('/api/v1', businessRoutes);
app.use(errorHandler);

const tokenFor = (role) => jwt.sign({ id: 7, username: role.toLowerCase(), role }, process.env.JWT_SECRET);
const as = (role) => ({ Authorization: `Bearer ${tokenFor(role)}` });
const api = {
  get: (path, role = 'User') => request(app).get(`/api/v1${path}`).set(as(role)),
  post: (path, body, role = 'Admin') => request(app).post(`/api/v1${path}`).set(as(role)).send(body),
  put: (path, body, role = 'User') => request(app).put(`/api/v1${path}`).set(as(role)).send(body),
};

const template = { id: 1, name: 'Offer', content: 'Hello {{1}}, W240 at {{2}}', message: 'Hello {{1}}, W240 at {{2}}', twilioContentSid: SID, twilioStatus: 'approved' };
const campaign = (id, contactIds = [1]) => ({ id, name: `C${id}`, contactIds, sentIds: [] });
const settings = { twilio_account_sid: 'ACtest', twilio_auth_token: 'tok', twilio_whatsapp_from: 'whatsapp:+14155238886', lead_whatsapp_daily_limit: '250', lead_whatsapp_mode: 'live' };

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
let campaigns;
let sendImpl;

beforeEach(() => {
  jest.clearAllMocks();
  fake.reset();
  Svc.releaseSlot();
  campaigns = new Map([[10, campaign(10)], [11, campaign(11)]]);
  fake.addLead({ id: 1, name: 'Ravi', phone: '9876543210' });
  AutomationSettings.getAll.mockResolvedValue({ ...settings });
  AutomationSettings.get.mockImplementation(async (k) => settings[k] ?? null);
  LeadCampaign.getById.mockImplementation(async (id) => campaigns.get(Number(id)) || null);
  LeadTemplate.getById.mockImplementation(async (id) => (Number(id) === 1 ? { ...template } : null));
  sendImpl = async () => reply(201, { sid: 'SM1', status: 'queued' });
  global.fetch = jest.fn(async (url, opts) => (opts.method === 'POST' ? sendImpl() : reply(200, { status: 'delivered' })));
});

afterEach(async () => {
  await Svc.waitForIdle();
  Svc.releaseSlot();
});

describe('people who replied STOP (spec 0003 AC8)', () => {
  const Inbox = require('../src/models/WhatsAppInbox.model');
  const STOPPED = new Set(['+919876543210']);
  const send = () => api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } });
  const posts = () => global.fetch.mock.calls.filter(([, opts]) => opts.method === 'POST').length;
  afterEach(() => Inbox.getOptedOut.mockImplementation(async () => new Set()));

  test('are skipped on send and on retry, and the others still get the message', async () => {
    fake.addLead({ id: 2, name: 'Sita', phone: '9876543211' });
    campaigns.set(10, campaign(10, [1, 2]));
    Inbox.getOptedOut.mockImplementation(async () => STOPPED);
    const res = await send();
    expect(res.body.data).toMatchObject({ queued: 1, skipped: { optedOut: 1 } });
    await Svc.waitForIdle();
    expect(posts()).toBe(1);
    expect(fake.row(10, 1)).toMatchObject({ status: 'skipped', errorMessage: 'Opted out (replied STOP)' });
    expect(fake.row(10, 2).status).toBe('sent');
  });

  test('a failed message is not retried after a STOP', async () => {
    sendImpl = async () => reply(400, { code: 21211, message: 'bad' });
    await send();
    await Svc.waitForIdle();
    expect(fake.row(10, 1).status).toBe('failed');
    Inbox.getOptedOut.mockImplementation(async () => STOPPED);
    const res = await api.post('/lead-campaigns/10/twilio-retry', {});
    expect(res.body.data).toMatchObject({ queued: 0, skipped: { optedOut: 1 } });
    expect(posts()).toBe(1);
  });

  test('a STOP that arrives after queueing still blocks the message', async () => {
    Inbox.getOptedOut.mockImplementationOnce(async () => new Set()).mockImplementation(async () => STOPPED);
    expect((await send()).body.data.queued).toBe(1);
    await Svc.waitForIdle();
    expect(posts()).toBe(0);
    expect(fake.row(10, 1)).toMatchObject({ status: 'skipped', errorMessage: 'Opted out (replied STOP)' });
  });

  test('if opt-outs cannot be read, nothing is sent', async () => {
    Inbox.getOptedOut.mockRejectedValue(new Error('db down'));
    expect((await send()).status).toBe(500);
    expect(posts()).toBe(0);
    expect(Svc.getRunState(10).activeCampaignId).toBeNull();
  });
});

const nothingWritten = () => {
  expect(fake.rows).toHaveLength(0);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(Svc.getRunState(10).activeCampaignId).toBeNull(); // no slot taken
};

// ------------------------------------------------------------------------------------------------
describe('AC1 template Content SID', () => {
  test('POST saves a valid SID and returns 201 as before', async () => {
    LeadTemplate.create.mockResolvedValue(5);
    const res = await api.post('/lead-templates', { name: 'Offer', content: 'Hi {{1}}', twilioContentSid: SID }, 'User');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, message: 'Template created', id: 5 });
    expect(LeadTemplate.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Offer', twilioContentSid: SID }));
  });

  test('a SID in lower-case hex is accepted', async () => {
    LeadTemplate.create.mockResolvedValue(5);
    const sid = `HX${'0123456789abcdef'.repeat(2)}`;
    expect((await api.post('/lead-templates', { name: 'T', twilioContentSid: sid }, 'User')).status).toBe(201);
  });

  test.each([
    ['too short', 'HX123'],
    ['33 hex characters', `HX${'a'.repeat(33)}`],
    ['non-hex', `HX${'g'.repeat(32)}`],
    ['lower-case prefix', `hx${'a'.repeat(32)}`],
    ['surrounding space', ` HX${'a'.repeat(32)}`],
    ['a number', 12345],
  ])('POST with a bad SID (%s) is 400 and nothing is saved', async (_, bad) => {
    const res = await api.post('/lead-templates', { name: 'Offer', content: 'x', twilioContentSid: bad }, 'User');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Twilio Content SID must look like HX followed by 32 hex characters' });
    expect(LeadTemplate.create).not.toHaveBeenCalled();
  });

  test.each([[null], ['']])('POST with %p stores NULL', async (value) => {
    LeadTemplate.create.mockResolvedValue(5);
    await api.post('/lead-templates', { name: 'Offer', content: 'x', twilioContentSid: value }, 'User');
    expect(LeadTemplate.create).toHaveBeenCalledWith(expect.objectContaining({ twilioContentSid: null }));
  });

  test('PUT saves the SID and returns the template with the message alias', async () => {
    LeadTemplate.update.mockResolvedValue({ ...template, id: 5 });
    const res = await api.put('/lead-templates/5', { name: 'Offer', content: 'Hello {{1}}, W240 at {{2}}', twilioContentSid: SID });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ id: 5, twilioContentSid: SID, message: 'Hello {{1}}, W240 at {{2}}' });
    expect(LeadTemplate.update).toHaveBeenCalledWith('5', expect.objectContaining({ name: 'Offer', twilioContentSid: SID }));
  });

  test.each([[null], ['']])('PUT with %p clears the SID', async (value) => {
    LeadTemplate.update.mockResolvedValue({ ...template, twilioContentSid: null });
    const res = await api.put('/lead-templates/1', { twilioContentSid: value });
    expect(res.status).toBe(200);
    expect(LeadTemplate.update).toHaveBeenCalledWith('1', expect.objectContaining({ twilioContentSid: null }));
    expect(res.body.data.twilioContentSid).toBeNull();
  });

  test('PUT without the field leaves the SID alone', async () => {
    LeadTemplate.update.mockResolvedValue({ ...template });
    await api.put('/lead-templates/1', { name: 'Renamed' });
    expect(LeadTemplate.update.mock.calls[0][1].twilioContentSid).toBeUndefined();
  });

  test('PUT with a bad SID is 400 and nothing is saved', async () => {
    const res = await api.put('/lead-templates/1', { twilioContentSid: 'HX123' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Twilio Content SID must look like HX followed by 32 hex characters');
    expect(LeadTemplate.update).not.toHaveBeenCalled();
  });

  test('PUT with an empty name is 400', async () => {
    const res = await api.put('/lead-templates/1', { name: '   ' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Template name is required' });
    expect(LeadTemplate.update).not.toHaveBeenCalled();
  });

  test('PUT on an unknown id is 404', async () => {
    LeadTemplate.update.mockResolvedValue(null);
    const res = await api.put('/lead-templates/999', { name: 'x', twilioContentSid: SID });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: 'Template not found' });
  });

  test('GET returns twilioContentSid on each row', async () => {
    LeadTemplate.getAll.mockResolvedValue([{ ...template }]);
    const res = await api.get('/lead-templates');
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ twilioContentSid: SID, message: expect.any(String) });
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC2 Admin only', () => {
  test.each([['Manager'], ['User']])('%s gets 403 on send and retry and nothing is written', async (role) => {
    for (const path of ['/lead-campaigns/10/twilio-send', '/lead-campaigns/10/twilio-retry']) {
      const res = await api.post(path, { templateId: 1, variables: { 2: 'x' } }, role);
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
    }
    expect(LeadCampaign.getById).not.toHaveBeenCalled();
    nothingWritten();
  });

  test('no token is 401', async () => {
    const res = await request(app).post('/api/v1/lead-campaigns/10/twilio-send').send({ templateId: 1 });
    expect(res.status).toBe(401);
  });

  test('an Admin gets 202 with the Summary', async () => {
    const res = await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: '₹850/kg' } }, 'Admin');
    expect(res.status).toBe(202);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      queued: 1, skipped: { noPhone: 0, alreadySent: 0, leadMissing: 0, optedOut: 0 }, deferred: 0,
      running: true, activeCampaignId: 10, limit: 250, usedLast24h: 0, mode: 'live',
    });
    await Svc.waitForIdle();
    expect(fake.row(10, 1).status).toBe('sent');
  });

  test('an Admin gets 202 on retry, with zeros when there is nothing to retry', async () => {
    const res = await api.post('/lead-campaigns/10/twilio-retry', {}, 'Admin');
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ queued: 0, deferred: 0, running: false, activeCampaignId: null });
  });

  test('every role can read progress', async () => {
    for (const role of ['Admin', 'Manager', 'User']) {
      expect((await api.get('/lead-campaigns/10/twilio-messages', role)).status).toBe(200);
    }
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC3 not configured / no SID', () => {
  test.each([['twilio_account_sid'], ['twilio_auth_token'], ['twilio_whatsapp_from']])(
    'an empty %s gives 400 "Twilio is not configured" and nothing is written',
    async (key) => {
      AutomationSettings.getAll.mockResolvedValue({ ...settings, [key]: '' });
      const send = await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } });
      expect(send.status).toBe(400);
      expect(send.body).toEqual({ success: false, message: 'Twilio is not configured' });
      const retry = await api.post('/lead-campaigns/10/twilio-retry', {});
      expect(retry.status).toBe(400);
      expect(retry.body.message).toBe('Twilio is not configured');
      nothingWritten();
    }
  );

  test('a template without a SID gives 400 and nothing is written', async () => {
    LeadTemplate.getById.mockResolvedValue({ ...template, twilioContentSid: null });
    const res = await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'This template has no Twilio Content SID' });
    nothingWritten();
  });

  test.each(['received', 'pending', 'rejected', 'paused', 'disabled', 'deleted', null])(
    'a live send of a template with status %s gives 400 and nothing is written (spec 0003 AC4)',
    async (twilioStatus) => {
      LeadTemplate.getById.mockResolvedValue({ ...template, twilioStatus });
      const res = await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('WhatsApp has not approved this template yet. Click "Sync templates" to check again.');
      nothingWritten();
    }
  );

  test('svr_welcome is sent with the lead name as variable "1" (spec 0003 AC5)', async () => {
    LeadTemplate.getById.mockResolvedValue({ ...template, name: 'svr_welcome', content: 'Hello {{1}}, welcome to SVR' });
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1 })).status).toBe(202);
    await Svc.waitForIdle();
    const sent = global.fetch.mock.calls.find(([, opts]) => opts.method === 'POST');
    expect(new URLSearchParams(sent[1].body).get('ContentVariables')).toBe('{"1":"Ravi"}');
  });

  test('checks run in order: campaign, template, SID, variables, configuration', async () => {
    AutomationSettings.getAll.mockResolvedValue({ ...settings, twilio_auth_token: '' });
    expect((await api.post('/lead-campaigns/999/twilio-send', { templateId: 1 })).body.message).toBe('Campaign not found');
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 999 })).body.message).toBe('Template not found');
    LeadTemplate.getById.mockResolvedValue({ ...template, twilioContentSid: null });
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1 })).body.message).toBe('This template has no Twilio Content SID');
    LeadTemplate.getById.mockResolvedValue({ ...template });
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: {} })).body.message).toBe('Missing value for {{2}}');
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } })).body.message).toBe('Twilio is not configured');
    expect((await api.post('/lead-campaigns/999/twilio-retry', {})).status).toBe(404);
    nothingWritten();
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC4 variables validation', () => {
  test.each([
    [{ 1: 'x' }, '{{1}} is always the lead name'],
    [{}, 'Missing value for {{2}}'],
    [{ 2: 'a\nb' }, 'Value for {{2}} is invalid'],
    [{ '02': 'x' }, '{{02}} is not in this template'],
    [{ 2: 'ok', 3: 'y' }, '{{3}} is not in this template'],
    [[1, 2], 'variables must be an object'],
  ])('variables %j gives 400 "%s" and nothing is written', async (variables, message) => {
    const res = await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message });
    nothingWritten();
  });

  test('omitted variables on a template that only uses {{1}} is accepted', async () => {
    LeadTemplate.getById.mockResolvedValue({ ...template, content: 'Hi {{1}}' });
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1 })).status).toBe(202);
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC13 one run at a time (real service)', () => {
  test('two simultaneous POSTs give exactly one 202 and one 409; other campaigns are blocked and report running:false', async () => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    sendImpl = () => held;

    const [a, b] = await Promise.all([
      api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } }),
      api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body).toEqual({ success: false, message: 'A WhatsApp send is already running' });

    // while X is running, nothing else can start
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } })).status).toBe(409);
    expect((await api.post('/lead-campaigns/10/twilio-retry', {})).status).toBe(409);
    expect((await api.post('/lead-campaigns/11/twilio-send', { templateId: 1, variables: { 2: 'x' } })).status).toBe(409);
    expect((await api.post('/lead-campaigns/11/twilio-retry', {})).status).toBe(409);

    const other = await api.get('/lead-campaigns/11/twilio-messages');
    expect(other.body.data).toMatchObject({ running: false, activeCampaignId: 10 });
    const own = await api.get('/lead-campaigns/10/twilio-messages');
    expect(own.body.data).toMatchObject({ running: true, activeCampaignId: 10 });
    expect(global.fetch.mock.calls.filter((c) => c[1].method === 'POST')).toHaveLength(1); // only one run happened

    release(reply(201, { sid: 'SM1', status: 'queued' }));
    await Svc.waitForIdle();

    const after = await api.get('/lead-campaigns/10/twilio-messages');
    expect(after.body.data).toMatchObject({ running: false, activeCampaignId: null });
    expect((await api.post('/lead-campaigns/11/twilio-retry', {})).status).toBe(202); // slot free again
  });

  test('a send that fails a check does not take the slot', async () => {
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: {} })).status).toBe(400);
    expect((await api.post('/lead-campaigns/10/twilio-send', { templateId: 1, variables: { 2: 'x' } })).status).toBe(202);
  });
});

// ------------------------------------------------------------------------------------------------
describe('AC17 progress response shape', () => {
  test('counts match the rows, the slot state, limit and usage are reported, and a deleted lead has leadName null', async () => {
    fake.addLead({ id: 2, name: 'Sita', phone: '9876543211' });
    fake.addRow({ campaignId: 10, leadId: 1, contentSid: SID, toNumber: '+919876543210', status: 'sent', twilioSid: 'SM1', twilioStatus: 'delivered' });
    fake.addRow({ campaignId: 10, leadId: 2, contentSid: SID, toNumber: '+919876543211', status: 'failed', errorCode: '21211', errorMessage: 'bad' });
    fake.addRow({ campaignId: 10, leadId: 3, contentSid: SID, toNumber: '+919876543212', status: 'deferred' }); // lead 3 does not exist
    fake.addRow({ campaignId: 99, leadId: 1, contentSid: SID, status: 'sent' }); // another campaign
    fake.attempts.push(Date.now(), Date.now());

    const res = await api.get('/lead-campaigns/10/twilio-messages', 'User');

    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.counts).toEqual({ queued: 0, sending: 0, accepted: 0, sent: 1, failed: 1, skipped: 0, deferred: 1 });
    expect(data).toMatchObject({ running: false, activeCampaignId: null, limit: 250, usedLast24h: 2 });
    expect(Object.keys(data).sort()).toEqual(['activeCampaignId', 'counts', 'limit', 'messages', 'mode', 'running', 'usedLast24h']);
    expect(data.messages).toHaveLength(3);
    expect(Object.keys(data.messages[0]).sort()).toEqual([
      'createdAt', 'errorCode', 'errorMessage', 'id', 'leadId', 'leadName', 'sentAt', 'status', 'toNumber', 'twilioSid', 'twilioStatus',
    ]);
    const byLead = Object.fromEntries(data.messages.map((m) => [m.leadId, m]));
    expect(byLead[1].leadName).toBe('Ravi');
    expect(byLead[3].leadName).toBeNull();
  });
});
