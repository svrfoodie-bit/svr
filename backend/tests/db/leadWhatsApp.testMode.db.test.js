/**
 * Opt-in real-database suite for spec 0002 (RUN_DB_TESTS=1). Like leadWhatsApp.db.test.js, it builds a THROWAWAY
 * local database, refuses a non-local DB_HOST, and drops the database afterwards.
 */
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

jest.mock('../../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const suite = process.env.RUN_DB_TESTS === '1' ? describe : describe.skip;
const BACKEND = path.join(__dirname, '..', '..');
const DB_NAME = `svr_wa_test_mode_${process.pid}_${Date.now()}`;
const SID = `HX${'a'.repeat(32)}`;

suite('test mode on a real database (throwaway DB)', () => {
  let admin;
  let pool;
  let Svc;
  let Msg;
  let LeadCampaign;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const snapshot = async () => {
    const out = {};
    for (const t of ['leads', 'lead_campaigns', 'lead_whatsapp_messages', 'lead_whatsapp_attempts']) {
      out[t] = await q(`SELECT * FROM ${t} ORDER BY id`);
    }
    return out;
  };
  const run = async (mode) => {
    const campaign = await LeadCampaign.getById(1);
    expect(Svc.reserveSlot(1, mode)).toBe(true);
    const out = await Svc.startSend({
      campaign, template: { id: 1, content: 'Hello {{1}}', twilioContentSid: SID }, variables: {},
      cfg: { accountSid: 'AC', authToken: 't', from: 'f' }, userId: 1, mode,
    });
    await Svc.waitForIdle();
    return out;
  };

  beforeAll(async () => {
    const host = process.env.DB_HOST || 'localhost';
    if (host !== 'localhost' && host !== '127.0.0.1') {
      throw new Error(`Refusing to run the DB suite against DB_HOST="${host}": only a local server is allowed`);
    }
    admin = await require('mysql2/promise').createConnection({
      host, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    });
    await admin.query(`CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4`);
    const env = { ...process.env, DB_NAME, NODE_ENV: 'test' };
    execFileSync(process.execPath, ['create-tables.js'], { cwd: BACKEND, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: BACKEND, env, stdio: 'pipe' });
    Object.assign(process.env, { DB_NAME, LEAD_WA_SEND_INTERVAL_MS: '0', LEAD_WA_STATUS_DELAY_MS: '0' });
    pool = require('../../src/config/database').promisePool;
    Msg = require('../../src/models/LeadWhatsAppMessage.model');
    Svc = require('../../src/services/leadWhatsApp.service');
    ({ LeadCampaign } = require('../../src/models/LeadCampaign.model'));
    await q(`INSERT INTO leads (id, name, phone, status) VALUES (1, 'A', '9876543210', 'New'), (2, 'B', '9876540001', 'New')`);
    await q(`INSERT INTO lead_campaigns (id, name, contactIds, sentIds) VALUES (1, 'C', '[1,2]', '[]')`);
  }, 180000);

  afterAll(async () => {
    try {
      if (pool) await require('../../src/config/database').pool.end();
    } finally {
      if (admin) {
        await admin.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
        await admin.end();
      }
    }
  }, 60000);

  test('migration 016: the mode starts as test, and the test tables match the live ones', async () => {
    const mode = await q(`SELECT settingValue FROM automation_settings WHERE settingKey = 'lead_whatsapp_mode'`);
    expect(mode[0].settingValue).toBe('test');
    const shape = (t) => q(`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [DB_NAME, t]);
    const keys = (t) => q(`SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [DB_NAME, t]);
    for (const t of ['messages', 'attempts']) {
      expect(await shape(`lead_whatsapp_test_${t}`)).toEqual(await shape(`lead_whatsapp_${t}`));
      expect(await keys(`lead_whatsapp_test_${t}`)).toEqual(await keys(`lead_whatsapp_${t}`));
    }
  });

  test('AC2, AC3, AC9: a test run changes no live table, does not affect a live run, and can be cleared', async () => {
    global.fetch = jest.fn(async () => { throw new Error('no network in test mode'); });
    const before = await snapshot();
    expect(await run('test')).toMatchObject({ queued: 2, mode: 'test' });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    expect((await Msg.forMode('test').getProgress(1)).counts).toMatchObject({ sent: 1, failed: 1 });
    expect(await Msg.forMode('test').getUsedLast24h()).toBe(2);

    let n = 0;
    global.fetch = jest.fn(async (url, opts) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(opts.method === 'POST' ? { sid: `SM${++n}`, status: 'queued' } : { status: 'delivered' }),
    }));
    expect(await run('live')).toMatchObject({ queued: 2, usedLast24h: 0, mode: 'live' });
    expect((await q('SELECT status, waSent FROM leads WHERE id = 1'))[0]).toEqual({ status: 'Contacted', waSent: 1 });

    const afterLive = await snapshot();
    await Msg.forMode('test').clearAll();
    expect(Number((await q('SELECT COUNT(*) AS n FROM lead_whatsapp_test_messages'))[0].n)).toBe(0);
    expect(Number((await q('SELECT COUNT(*) AS n FROM lead_whatsapp_test_attempts'))[0].n)).toBe(0);
    expect(await snapshot()).toEqual(afterLive);
  });

  test('only the test model can be cleared, and an unknown mode gives the test model', () => {
    expect(Msg.forMode('live')).toBe(Msg);
    expect(Msg.clearAll).toBeUndefined();
    expect(Msg.forMode(undefined)).toBe(Msg.forMode('test'));
    expect(Msg.forMode('test')).not.toBe(Msg);
  });
});
