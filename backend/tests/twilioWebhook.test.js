// Incoming WhatsApp webhook (spec 0003, AC7): the signature check and the reply to Twilio.
// What gets saved is tested against a real database in db/whatsAppInbox.db.test.js.
jest.mock('../src/config/database', () => ({ promisePool: { query: jest.fn(), getConnection: jest.fn() }, pool: {} }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/AutomationSettings.model', () => ({ get: jest.fn(), getAll: jest.fn() }));
jest.mock('../src/models/WhatsAppInbox.model', () => ({ saveInbound: jest.fn(), getOptedOut: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const AutomationSettings = require('../src/models/AutomationSettings.model');
const Inbox = require('../src/models/WhatsAppInbox.model');
const NotificationService = require('../src/services/notificationService');
const { errorHandler } = require('../src/middleware/errorHandler');

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use('/api/webhooks/twilio', require('../src/routes/webhook.routes'));
app.use(errorHandler);

const PATH = '/api/webhooks/twilio/incoming';
const TOKEN = 'webhook-test-token';
const message = { From: 'whatsapp:+919876543210', Body: 'Hi', MessageSid: 'SM1', ProfileName: 'Ravi', NumMedia: '0' };

// Twilio's documented algorithm, written out here so the test doesn't trust the code it checks.
const sign = (params, url = `https://svr.example${PATH}`, token = TOKEN) => crypto.createHmac('sha1', token)
  .update(Object.keys(params).sort().reduce((text, key) => text + key + params[key], url)).digest('base64');
const post = (params, signature) => {
  const req = request(app).post(PATH).type('form');
  if (signature !== undefined) req.set('X-Twilio-Signature', signature);
  return req.send(params);
};

const env = { ...process.env };
let settings;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.PUBLIC_BASE_URL = 'https://svr.example';
  delete process.env.TWILIO_SKIP_SIGNATURE;
  process.env.NODE_ENV = 'test';
  settings = { twilio_auth_token: TOKEN, owner_phone: '9000728565' };
  AutomationSettings.get.mockImplementation(async (key) => settings[key] ?? null);
  AutomationSettings.getAll.mockImplementation(async () => settings);
  Inbox.saveInbound.mockResolvedValue({ duplicate: false });
});
afterAll(() => { process.env = env; });

test('a genuine message is saved and answered with empty TwiML', async () => {
  const res = await post(message, sign(message));
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toMatch(/text\/xml/);
  expect(res.text).toBe('<Response></Response>');
  expect(Inbox.saveInbound).toHaveBeenCalledWith({
    phone: '+919876543210', name: 'Ravi', body: 'Hi', mediaUrl: null, sid: 'SM1', ownerPhone: '+919000728565',
  });
});

test('a slash at the end of PUBLIC_BASE_URL does not matter', async () => {
  process.env.PUBLIC_BASE_URL = 'https://svr.example/';
  expect((await post(message, sign(message))).status).toBe(200);
});

test.each([
  ['no signature', () => undefined],
  ['a made-up signature', () => 'abc'],
  ['a signature for another message', () => sign({ ...message, Body: 'STOP' })],
  ['a signature for another address', () => sign(message, `https://other.example${PATH}`)],
  ['a signature made with another token', () => sign(message, undefined, 'wrong')],
])('%s: 403 and nothing is saved', async (_, signature) => {
  expect((await post(message, signature())).status).toBe(403);
  expect(Inbox.saveInbound).not.toHaveBeenCalled();
});

test.each([
  ['PUBLIC_BASE_URL is missing', () => { delete process.env.PUBLIC_BASE_URL; }],
  ['no Auth Token is saved', () => { settings.twilio_auth_token = ''; }],
])('%s: 403, never accepted unchecked', async (_, setup) => {
  setup();
  expect((await post(message, sign(message))).status).toBe(403);
  expect(Inbox.saveInbound).not.toHaveBeenCalled();
});

test('TWILIO_SKIP_SIGNATURE works locally, but is ignored in production', async () => {
  process.env.TWILIO_SKIP_SIGNATURE = 'true';
  expect((await post(message)).status).toBe(200);
  process.env.NODE_ENV = 'production';
  expect((await post(message)).status).toBe(403);
  process.env.NODE_ENV = 'test';
  process.env.TWILIO_SKIP_SIGNATURE = 'false';
  expect((await post(message)).status).toBe(403);
});

test.each([
  ['a photo with no text', { Body: '', NumMedia: '1', MediaUrl0: 'https://api.twilio.com/m1' }, { body: '[media]', mediaUrl: 'https://api.twilio.com/m1' }],
  ['a photo with a caption', { Body: 'Price?', NumMedia: '1', MediaUrl0: 'https://api.twilio.com/m1' }, { body: 'Price?', mediaUrl: 'https://api.twilio.com/m1' }],
  ['neither text nor media', { Body: '' }, { body: '[no text]', mediaUrl: null }],
])('%s', async (_, extra, expected) => {
  const params = { ...message, ...extra };
  await post(params, sign(params));
  expect(Inbox.saveInbound).toHaveBeenCalledWith(expect.objectContaining(expected));
});

test.each([[{ From: 'whatsapp:IN.12345' }], [{ From: '' }], [{ MessageSid: '' }]])('%j has no usable phone or id: accepted but not saved', async (extra) => {
  const params = { ...message, ...extra };
  expect((await post(params, sign(params))).status).toBe(200);
  expect(Inbox.saveInbound).not.toHaveBeenCalled();
});

test('a database error gives 500, so Twilio records the failure', async () => {
  Inbox.saveInbound.mockRejectedValue(new Error('db down'));
  expect((await post(message, sign(message))).status).toBe(500);
});

describe('notify() and opt-outs (AC8)', () => {
  beforeEach(() => {
    Object.assign(settings, { twilio_account_sid: 'ACtest', twilio_whatsapp_from: 'whatsapp:+911' });
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ sid: 'SM9' }) }));
  });

  test('a phone that replied STOP gets nothing', async () => {
    Inbox.getOptedOut.mockResolvedValue(new Set(['+919876543210']));
    await expect(NotificationService.notify('98765 43210', 'Hello')).rejects.toThrow('replied STOP');
    expect(Inbox.getOptedOut).toHaveBeenCalledWith(['+919876543210']);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('others still get their message', async () => {
    Inbox.getOptedOut.mockResolvedValue(new Set());
    await NotificationService.notify('9876543210', 'Hello');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
