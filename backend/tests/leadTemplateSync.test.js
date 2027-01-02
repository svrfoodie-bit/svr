// Sync templates from Twilio (spec 0003): route -> service -> Twilio client, with only fetch and the database faked.
process.env.JWT_SECRET = 'route-test-secret';

jest.mock('../src/config/database', () => ({
  promisePool: { query: jest.fn(), getConnection: jest.fn() },
  pool: {},
}));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/AutomationSettings.model', () => ({ get: jest.fn(), getAll: jest.fn() }));
jest.mock('../src/models/LeadCampaign.model', () => ({
  LeadCampaign: {},
  LeadTemplate: { saveSynced: jest.fn() },
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const AutomationSettings = require('../src/models/AutomationSettings.model');
const { LeadTemplate } = require('../src/models/LeadCampaign.model');
const businessRoutes = require('../src/routes/business.routes');
const { errorHandler } = require('../src/middleware/errorHandler');

const app = express();
app.use(express.json());
app.use('/api/v1', businessRoutes);
app.use(errorHandler);

const sync = (role = 'Admin') => request(app).post('/api/v1/lead-templates/twilio-sync')
  .set({ Authorization: `Bearer ${jwt.sign({ id: 7, username: 'x', role }, process.env.JWT_SECRET)}` });

const SID = (c) => `HX${c.repeat(32)}`;
const FIRST = 'https://content.twilio.com/v1/ContentAndApprovals?PageSize=100';
const item = (sid, name, body, status, extra = {}) => ({
  sid, friendly_name: name, types: { 'twilio/text': { body } }, approval_requests: { name, status }, ...extra,
});
const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
const page = (contents, next = null) => reply(200, { contents, meta: { next_page_url: next } });

beforeEach(() => {
  jest.clearAllMocks();
  AutomationSettings.getAll.mockResolvedValue({ twilio_account_sid: 'ACtest', twilio_auth_token: 'top-token', lead_whatsapp_mode: 'test' });
  LeadTemplate.saveSynced.mockResolvedValue({ added: 1, updated: 0, removed: 0 });
  global.fetch = jest.fn();
});

test('reads every page and passes the text and approval status on (AC1)', async () => {
  const next = 'https://content.twilio.com/v1/ContentAndApprovals?PageSize=100&PageToken=abc';
  global.fetch
    .mockResolvedValueOnce(page([item(SID('a'), 'svr_welcome', 'Hello {{1}}', 'received')], next))
    .mockResolvedValueOnce(page([item(SID('b'), 'offer', 'W240 at {{2}}, {{1}}', 'Approved')]));
  const res = await sync();
  expect(res.status).toBe(200);
  expect(res.body.data).toEqual({ total: 2, added: 1, updated: 0, removed: 0, skipped: 0 });
  expect(global.fetch.mock.calls.map((c) => c[0])).toEqual([FIRST, next]);
  expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe(`Basic ${Buffer.from('ACtest:top-token').toString('base64')}`);
  expect(LeadTemplate.saveSynced).toHaveBeenCalledWith([
    { sid: SID('a'), name: 'svr_welcome', content: 'Hello {{1}}', status: 'received', supported: true },
    { sid: SID('b'), name: 'offer', content: 'W240 at {{2}}, {{1}}', status: 'approved', supported: true },
  ], 7);
});

test.each([
  ['nested under whatsapp', { whatsapp: { status: 'approved' } }, 'approved'],
  ['a list', [{ status: 'pending' }], 'pending'],
  ['missing', undefined, 'unsubmitted'],
  ['empty', {}, 'unsubmitted'],
])('approval data %s', async (_, approval, expected) => {
  global.fetch.mockResolvedValue(page([item(SID('a'), 't', 'Hi', '', { approval_requests: approval })]));
  await sync();
  expect(LeadTemplate.saveSynced.mock.calls[0][0][0].status).toBe(expected);
});

test('a template with no text, or with variables outside the text, is reported as skipped', async () => {
  global.fetch.mockResolvedValue(page([
    item(SID('a'), 'list', '', 'approved', { types: { 'twilio/media': { media: ['https://x/{{1}}.png'] } } }),
    item(SID('b'), 'card', '', 'approved', { types: { 'twilio/media': { body: 'Hi {{1}}', media: ['https://x/{{2}}.png'] } } }),
  ]));
  const res = await sync();
  expect(res.body.data).toMatchObject({ total: 2, skipped: 2 });
  expect(LeadTemplate.saveSynced.mock.calls[0][0].map((t) => t.supported)).toEqual([false, false]);
});

test.each([
  ['wrong credentials', () => reply(401, { code: 20003, message: 'Authenticate' }), /Account SID or Auth Token/],
  ['a server error', () => reply(500, { message: 'oops' }), /Could not load templates from Twilio/],
  ['a reply without a list', () => reply(200, { meta: {} }), /Could not load templates from Twilio/],
  ['a next page on another host', () => page([], 'https://content.twilio.com.evil.example/x'), /Could not load templates from Twilio/],
])('%s: 502, nothing saved, no credential shown (AC2)', async (_, make, message) => {
  global.fetch.mockImplementation(async () => make());
  const res = await sync();
  expect(res.status).toBe(502);
  expect(res.body.message).toMatch(message);
  expect(JSON.stringify(res.body)).not.toMatch(/ACtest|top-token/);
  expect(LeadTemplate.saveSynced).not.toHaveBeenCalled();
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('a failure on the second page saves nothing (AC2)', async () => {
  global.fetch
    .mockResolvedValueOnce(page([item(SID('a'), 't', 'Hi', 'approved')], `${FIRST}&PageToken=b`))
    .mockResolvedValueOnce(reply(500, {}));
  expect((await sync()).status).toBe(502);
  expect(LeadTemplate.saveSynced).not.toHaveBeenCalled();
});

test('without credentials: 400 and no request', async () => {
  AutomationSettings.getAll.mockResolvedValue({ twilio_account_sid: 'ACtest', twilio_auth_token: '' });
  const res = await sync();
  expect(res.status).toBe(400);
  expect(res.body.message).toBe('Save the Twilio Account SID and Auth Token in Automation Center first');
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each(['User', 'Manager'])('%s gets 403 (AC3)', async (role) => {
  expect((await sync(role)).status).toBe(403);
  expect(global.fetch).not.toHaveBeenCalled();
});

test('two syncs at the same time share one run, so a template is not added twice', async () => {
  const { syncTemplates } = require('../src/services/leadTemplateSync.service');
  global.fetch.mockImplementation(async () => page([item(SID('a'), 't', 'Hi', 'approved')]));
  const cfg = { accountSid: 'ACtest', authToken: 't' };
  await Promise.all([syncTemplates(cfg, 7), syncTemplates(cfg, 7)]);
  expect(LeadTemplate.saveSynced).toHaveBeenCalledTimes(1);
});
