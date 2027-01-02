// Spec 0002: automation settings, "Run Now" and "Test" are Admin-only, plus the test / live switch rules.
process.env.JWT_SECRET = 'route-test-secret';

jest.mock('../src/config/database', () => ({ promisePool: { query: jest.fn(), getConnection: jest.fn() }, pool: {} }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/models/AutomationSettings.model', () => ({ get: jest.fn(), getAll: jest.fn(), setMany: jest.fn() }));
jest.mock('../src/services/notificationService', () => ({ sendTest: jest.fn() }));
jest.mock('../src/services/scheduler.service', () => ({ reloadAutomationJobs: jest.fn(), getStatus: jest.fn() }));
jest.mock('../src/services/automationJobs.service', () => ({
  runPaymentReminders: jest.fn(), runStockAlert: jest.fn(), runDepreciation: jest.fn(), runGSTCompile: jest.fn(),
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const AutomationSettings = require('../src/models/AutomationSettings.model');
const NotificationService = require('../src/services/notificationService');
const jobs = require('../src/services/automationJobs.service');

const app = express();
app.use(express.json());
app.use('/api/v1', require('../src/routes/business.routes'));

const MASK = '••••••••';
const creds = { twilio_account_sid: 'ACreal', twilio_auth_token: 'tok', twilio_whatsapp_from: 'whatsapp:+911' };
const call = (method, path, body, role) => request(app)[method](`/api/v1/automation/${path}`)
  .set({ Authorization: `Bearer ${jwt.sign({ id: 7, role }, process.env.JWT_SECRET)}` }).send(body);

let saved;
beforeEach(() => {
  jest.clearAllMocks();
  saved = { ...creds, lead_whatsapp_mode: 'test' };
  AutomationSettings.getAll.mockImplementation(async () => ({ ...saved }));
});

describe('AC7 Admin only', () => {
  const requests = [
    ['settings', { owner_phone: '9876543210' }],
    ['trigger/payment_reminder', {}],
    ['trigger/depreciation', {}],
    ['test-notification', { phone: '9876543210' }],
  ];
  const denied = ['Manager', 'User'].flatMap((role) => requests.map(([path, body]) => [role, path, body]));

  test.each(denied)('%s gets 403 on %s and nothing happens', async (role, path, body) => {
    expect((await call('post', path, body, role)).status).toBe(403);
    expect(AutomationSettings.setMany).not.toHaveBeenCalled();
    expect(NotificationService.sendTest).not.toHaveBeenCalled();
    expect(jobs.runPaymentReminders).not.toHaveBeenCalled();
    expect(jobs.runDepreciation).not.toHaveBeenCalled();
  });

  test.each(requests)('an Admin can use %s', async (path, body) => {
    expect((await call('post', path, body, 'Admin')).status).toBe(200);
  });
});

test('everyone can read settings; the token is always masked, the Account SID only for non-Admins', async () => {
  const admin = (await call('get', 'settings', undefined, 'Admin')).body.data;
  expect(admin).toMatchObject({ twilio_account_sid: 'ACreal', twilio_auth_token: MASK, lead_whatsapp_mode: 'test' });
  const user = (await call('get', 'settings', undefined, 'User')).body.data;
  expect(user).toMatchObject({ twilio_account_sid: MASK, twilio_auth_token: MASK });
});

describe('Auth Token display and saving', () => {
  const TOKEN = 'abcdefghijklmnopqrstuvwxyz991234';

  test('only the last 4 characters are shown, and only to an Admin', async () => {
    saved.twilio_auth_token = TOKEN;
    const admin = await call('get', 'settings', undefined, 'Admin');
    expect(admin.body.data.twilio_auth_token).toBe('••••1234');
    expect(admin.text).not.toContain(TOKEN);
    expect((await call('get', 'settings', undefined, 'Manager')).body.data.twilio_auth_token).toBe(MASK);
  });

  test.each([['••••1234'], [MASK], [''], ['   '], [null]])('saving %p keeps the saved token', async (value) => {
    expect((await call('post', 'settings', { owner_phone: '1', twilio_auth_token: value }, 'Admin')).status).toBe(200);
    expect(AutomationSettings.setMany).toHaveBeenCalledWith({ owner_phone: '1' });
  });

  test('a new token is saved without surrounding spaces', async () => {
    await call('post', 'settings', { twilio_auth_token: ` ${TOKEN} ` }, 'Admin');
    expect(AutomationSettings.setMany).toHaveBeenCalledWith({ twilio_auth_token: TOKEN });
  });
});

describe('AC8 switching mode', () => {
  const save = (body) => call('post', 'settings', body, 'Admin');

  test.each([['LIVE'], [''], [null], [true], ['prod']])('mode %p is 400 and nothing is saved', async (mode) => {
    const res = await save({ owner_phone: '1', lead_whatsapp_mode: mode });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('WhatsApp mode must be test or live');
    expect(AutomationSettings.setMany).not.toHaveBeenCalled();
  });

  test.each([['twilio_account_sid'], ['twilio_auth_token'], ['twilio_whatsapp_from']])('live without %s is 400 and nothing is saved', async (key) => {
    saved[key] = ' ';
    const res = await save({ owner_phone: '1', lead_whatsapp_mode: 'live' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Add the Twilio details before going live');
    expect(AutomationSettings.setMany).not.toHaveBeenCalled();
  });

  test('live is refused when the same request clears a credential', async () => {
    expect((await save({ lead_whatsapp_mode: 'live', twilio_account_sid: '' })).status).toBe(400);
  });

  test('live works with saved credentials (the token arrives masked) or with new ones', async () => {
    expect((await save({ lead_whatsapp_mode: 'live', twilio_auth_token: MASK })).status).toBe(200);
    expect(AutomationSettings.setMany).toHaveBeenLastCalledWith({ lead_whatsapp_mode: 'live' });
    saved = {};
    expect((await save({ lead_whatsapp_mode: 'live', ...creds })).status).toBe(200);
  });

  test('test mode needs no credentials', async () => {
    saved = {};
    expect((await save({ lead_whatsapp_mode: 'test' })).status).toBe(200);
  });
});
