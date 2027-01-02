// Spec 0002: Lead Manager WhatsApp test mode, through the real routes, controller and service.
process.env.JWT_SECRET = 'route-test-secret';
process.env.LEAD_WA_SEND_INTERVAL_MS = '0';
process.env.LEAD_WA_STATUS_DELAY_MS = '0';

jest.mock('../src/config/database', () => ({ promisePool: { query: jest.fn(), getConnection: jest.fn() }, pool: {} }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/LeadWhatsAppMessage.model', () => require('./helpers/fakeLeadWhatsAppMessage'));
jest.mock('../src/models/WhatsAppInbox.model', () => ({ getOptedOut: jest.fn(async () => new Set()) })); // nobody replied STOP
jest.mock('../src/models/AutomationSettings.model', () => ({ get: jest.fn(), getAll: jest.fn() }));
jest.mock('../src/models/LeadCampaign.model', () => ({
  LeadCampaign: { getById: jest.fn(), delete: jest.fn() },
  LeadTemplate: { getById: jest.fn() },
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const AutomationSettings = require('../src/models/AutomationSettings.model');
const { LeadCampaign, LeadTemplate } = require('../src/models/LeadCampaign.model');
const live = require('./helpers/fakeLeadWhatsAppMessage');
const Svc = require('../src/services/leadWhatsApp.service');

const SID = `HX${'a'.repeat(32)}`;
const app = express();
app.use(express.json());
app.use('/api/v1', require('../src/routes/business.routes'));
app.use(require('../src/middleware/errorHandler').errorHandler);

const call = (method, path, body, role = 'Admin') => request(app)[method](`/api/v1/lead-campaigns/${path}`)
  .set({ Authorization: `Bearer ${jwt.sign({ id: 7, username: 'x', role }, process.env.JWT_SECRET)}` }).send(body);
const send = (extra = {}) => call('post', '10/twilio-send', { templateId: 1, ...extra });
const retry = (extra = {}) => call('post', '10/twilio-retry', extra);

const testStore = live.test;
let settings;
let template;
let contactIds;
const addLead = (id, last4) => live.addLead({ id, name: `Lead ${id}`, phone: `987654${last4}` });

beforeEach(() => {
  jest.clearAllMocks();
  live.reset();
  Svc.releaseSlot();
  settings = {
    twilio_account_sid: 'ACreal', twilio_auth_token: 'real', twilio_whatsapp_from: 'whatsapp:+911',
    lead_whatsapp_daily_limit: '250', lead_whatsapp_mode: 'test',
  };
  template = { id: 1, name: 'Offer', content: 'Hello {{1}}', twilioContentSid: SID, twilioStatus: 'approved' };
  contactIds = [1];
  addLead(1, '3210');
  AutomationSettings.getAll.mockImplementation(async () => ({ ...settings }));
  AutomationSettings.get.mockImplementation(async (k) => settings[k] ?? null);
  LeadCampaign.getById.mockImplementation(async (id) => ({ id: Number(id), name: 'C', contactIds, sentIds: [] }));
  LeadTemplate.getById.mockImplementation(async () => ({ ...template }));
  global.fetch = jest.fn(async (url, opts) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(opts.method === 'POST' ? { sid: 'SMreal', status: 'queued' } : { status: 'delivered' }),
  }));
});

afterEach(async () => {
  await Svc.waitForIdle();
  Svc.releaseSlot();
});

describe('AC1 test mode never calls Twilio', () => {
  test.each([['test'], [undefined], [''], ['LIVE'], ['true']])('mode %p: send and retry stay local, even with real credentials', async (mode) => {
    settings.lead_whatsapp_mode = mode;
    const res = await send();
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ queued: 1, mode: 'test' });
    await Svc.waitForIdle();
    expect((await retry()).status).toBe(202);
    await Svc.waitForIdle();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(testStore.row(10, 1)).toMatchObject({ status: 'sent', twilioStatus: 'delivered' });
    expect(testStore.row(10, 1).twilioSid).toMatch(/^TEST-/);
    expect(live.rows).toHaveLength(0);
    expect(live.attempts).toHaveLength(0);
  });

  test('a caller that forgets the mode gets test mode', async () => {
    Svc.reserveSlot(10);
    const cfg = { accountSid: 'AC', authToken: 't', from: 'f' };
    await Svc.startSend({ campaign: { id: 10, contactIds }, template, variables: {}, cfg, userId: 1 });
    await Svc.waitForIdle();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(testStore.rows).toHaveLength(1);
  });

  test('exactly "live" does call Twilio', async () => {
    settings.lead_whatsapp_mode = 'live';
    expect((await send()).body.data.mode).toBe('live');
    await Svc.waitForIdle();
    expect(live.row(10, 1).twilioSid).toBe('SMreal');
    expect(testStore.rows).toHaveLength(0);
  });
});

test('AC3 a test delivery does not block or count against a live send', async () => {
  settings.lead_whatsapp_daily_limit = '1';
  await send();
  await Svc.waitForIdle();
  expect(testStore.attempts).toHaveLength(1);
  settings.lead_whatsapp_mode = 'live';
  expect((await send()).body.data).toMatchObject({ queued: 1, deferred: 0, usedLast24h: 0 });
});

describe('AC4 the phone number picks the result', () => {
  test('0001 invalid, 0002 undelivered, 0003 timeout, anything else delivered', async () => {
    ['0001', '0002', '0003', '5555'].forEach((last4, i) => addLead(i + 1, last4));
    contactIds = [1, 2, 3, 4];
    await send();
    await Svc.waitForIdle();
    expect(testStore.row(10, 1)).toMatchObject({ status: 'failed', errorCode: '21211' });
    expect(testStore.row(10, 2)).toMatchObject({ status: 'failed', errorCode: '63049', twilioStatus: 'undelivered' });
    expect(testStore.row(10, 3)).toMatchObject({ status: 'failed', errorCode: 'TIMEOUT' });
    expect(testStore.row(10, 4).status).toBe('sent');
    expect((await retry()).body.data.queued).toBe(2); // the timeout is never resent
  });

  test('0004 is a setup error: the run stops and the rest are deferred', async () => {
    addLead(1, '0004');
    addLead(2, '5555');
    contactIds = [1, 2];
    await send();
    await Svc.waitForIdle();
    expect(testStore.row(10, 1)).toMatchObject({ status: 'failed', errorCode: '63007' });
    expect(testStore.row(10, 2)).toMatchObject({ status: 'deferred', errorMessage: 'Stopped after Twilio error 63007' });
  });
});

describe('AC5 no credentials and no Content SID', () => {
  beforeEach(() => {
    settings.twilio_account_sid = '';
    template.twilioContentSid = null;
  });

  test('a test send works', async () => {
    expect((await send()).status).toBe(202);
    await Svc.waitForIdle();
    expect(testStore.row(10, 1).status).toBe('sent');
    expect(testStore.row(10, 1).contentSid).toMatch(/^HX\d{32}$/);
  });

  test('a live send gives the same errors as before', async () => {
    settings.lead_whatsapp_mode = 'live';
    expect((await send()).body.message).toBe('This template has no Twilio Content SID');
    template.twilioContentSid = SID;
    expect((await send()).body.message).toBe('Twilio is not configured');
  });
});

test('AC6 a run finishes in the mode it started with', async () => {
  addLead(2, '5555');
  contactIds = [1, 2];
  process.env.LEAD_WA_SEND_INTERVAL_MS = '100';
  try {
    await send();
    settings.lead_whatsapp_mode = 'live';
    const during = (await call('get', '10/twilio-messages', undefined, 'User')).body.data;
    expect(during).toMatchObject({ mode: 'live', running: false, activeCampaignId: 10 }); // no live run is active
    await Svc.waitForIdle();
  } finally {
    process.env.LEAD_WA_SEND_INTERVAL_MS = '0';
  }
  expect(global.fetch).not.toHaveBeenCalled();
  expect(testStore.rows.map((r) => r.status)).toEqual(['sent', 'sent']);
  expect(live.rows).toHaveLength(0);
});

test.each([['test', 'live'], ['live', 'test']])('a page showing %s while the setting is %s gets 409 and nothing is sent', async (shown, actual) => {
  settings.lead_whatsapp_mode = actual;
  for (const res of [await send({ mode: shown }), await retry({ mode: shown })]) {
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('The WhatsApp mode has changed. Reload the page and try again.');
  }
  expect(live.rows.length + testStore.rows.length).toBe(0);
  expect(global.fetch).not.toHaveBeenCalled();
});

describe('AC7 and AC9 clearing test data', () => {
  beforeEach(() => {
    live.addRow({ campaignId: 10, leadId: 1, contentSid: SID, status: 'sent' });
    testStore.addRow({ campaignId: 10, leadId: 1, contentSid: SID, status: 'sent' });
  });

  test('an Admin empties only the test store', async () => {
    expect((await call('delete', 'twilio-test-data')).status).toBe(200);
    expect(testStore.rows).toHaveLength(0);
    expect(live.rows).toHaveLength(1);
    expect(LeadCampaign.delete).not.toHaveBeenCalled(); // not mistaken for DELETE /lead-campaigns/:id
    expect(Svc.reserveSlot(10)).toBe(true); // the slot is free again
  });

  test.each([['Manager'], ['User']])('%s gets 403', async (role) => {
    expect((await call('delete', 'twilio-test-data', undefined, role)).status).toBe(403);
    expect(testStore.rows).toHaveLength(1);
  });

  test('409 while a run is active', async () => {
    Svc.reserveSlot(10);
    expect((await call('delete', 'twilio-test-data')).status).toBe(409);
    expect(testStore.rows).toHaveLength(1);
  });
});
