/**
 * Opt-in real-database suite for spec 0001. Skipped unless RUN_DB_TESTS=1.
 *
 * It creates a THROWAWAY database on the local server, builds it with create-tables.js + the migrations
 * (the same path as a fresh install), runs the real model SQL against it, and drops it afterwards.
 * It refuses any DB_HOST that is not localhost / 127.0.0.1 and never touches the configured DB_NAME.
 */
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

jest.mock('../../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const enabled = process.env.RUN_DB_TESTS === '1';
const suite = enabled ? describe : describe.skip;

const BACKEND = path.join(__dirname, '..', '..');
const DB_NAME = `svr_wa_test_${process.pid}_${Date.now()}`;
const SID = `HX${'a'.repeat(32)}`;
const OTHER_SID = `HX${'b'.repeat(32)}`;

suite('lead WhatsApp SQL on a real database (throwaway DB)', () => {
  let admin; // connection without a default database
  let pool;
  let Msg;
  let LeadCampaign;

  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const rowOf = async (campaignId, leadId, sid = SID) => (await q(
    'SELECT * FROM lead_whatsapp_messages WHERE campaignId = ? AND leadId = ? AND contentSid = ?', [campaignId, leadId, sid]
  ))[0];
  const insertMsg = async (over) => {
    const row = {
      leadId: 1, campaignId: 1, templateId: 1, contentSid: SID, contentVariables: '{"1":"old"}', toNumber: '+919876543210',
      status: 'queued', twilioStatus: null, errorCode: null, errorMessage: null, twilioSid: null, createdBy: 1, ...over,
    };
    const cols = Object.keys(row);
    const [r] = await pool.query(`INSERT INTO lead_whatsapp_messages (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(row));
    return r.insertId;
  };
  const insertLead = async (id, over = {}) => {
    const lead = { id, name: `Lead ${id}`, phone: '9876543210', status: 'New', waSent: 0, ...over };
    const cols = Object.keys(lead);
    await pool.query(`INSERT INTO leads (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, Object.values(lead));
  };
  const reset = async () => {
    for (const t of ['lead_whatsapp_messages', 'lead_whatsapp_attempts', 'leads', 'lead_campaigns']) await q(`DELETE FROM ${t}`);
  };

  beforeAll(async () => {
    const host = process.env.DB_HOST || 'localhost';
    if (host !== 'localhost' && host !== '127.0.0.1') {
      throw new Error(`Refusing to run the DB suite against DB_HOST="${host}": only a local server is allowed`);
    }
    const mysql = require('mysql2/promise');
    admin = await mysql.createConnection({
      host, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    });
    await admin.query(`CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4`);

    // Build it like a fresh install: bootstrap tables, then every migration (015 included).
    const env = { ...process.env, DB_NAME, NODE_ENV: 'test' };
    execFileSync(process.execPath, ['create-tables.js'], { cwd: BACKEND, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: BACKEND, env, stdio: 'pipe' });

    // Only now load the app's pool, so it points at the throwaway database.
    process.env.DB_NAME = DB_NAME;
    pool = require('../../src/config/database').promisePool;
    Msg = require('../../src/models/LeadWhatsAppMessage.model');
    ({ LeadCampaign } = require('../../src/models/LeadCampaign.model'));
  }, 180000);

  afterAll(async () => {
    try {
      if (pool) await require('../../src/config/database').pool.end();
    } finally {
      if (admin) {
        if (DB_NAME.startsWith('svr_wa_test_')) await admin.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
        await admin.end();
      }
    }
  }, 60000);

  beforeEach(reset);

  test('fresh install: create-tables.js + migrations give the new column, tables, indexes and the limit setting; migrate again is a no-op', async () => {
    const cols = await q(`SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'lead_templates'`, [DB_NAME]);
    expect(cols.map((c) => c.COLUMN_NAME)).toContain('twilioContentSid');
    const idx = await q(`SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'lead_whatsapp_messages'`, [DB_NAME]);
    expect(idx.map((i) => i.INDEX_NAME).sort()).toEqual(['PRIMARY', 'idx_lwm_status', 'idx_lwm_to_sid', 'uq_lwm_campaign_lead_sid']);
    const attempts = await q(`SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'lead_whatsapp_attempts'`, [DB_NAME]);
    expect(attempts.map((i) => i.INDEX_NAME).sort()).toEqual(['PRIMARY', 'idx_lwa_attempted']);
    const setting = await q(`SELECT settingValue FROM automation_settings WHERE settingKey = 'lead_whatsapp_daily_limit'`);
    expect(setting[0].settingValue).toBe('250');
    const applied = await q(`SELECT name FROM schema_migrations WHERE name LIKE '015%'`);
    expect(applied).toHaveLength(1);

    const out = execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: BACKEND, env: { ...process.env, DB_NAME }, encoding: 'utf8' });
    expect(out).toContain('Nothing to apply.');
  });

  test('migration 015 is idempotent when re-run raw on top of create-tables.js objects', async () => {
    const { runPortableSql } = require('../../src/utils/schemaHelpers');
    const fs = require('fs');
    const sql = fs.readFileSync(path.join(BACKEND, 'migrations', '015_lead_whatsapp_twilio.sql'), 'utf8');
    const mysql = require('mysql2/promise');
    const conn = await mysql.createConnection({
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER,
      password: process.env.DB_PASSWORD, database: DB_NAME, multipleStatements: true,
    });
    try {
      await expect(runPortableSql(conn, sql)).resolves.toBeUndefined();
    } finally {
      await conn.end();
    }
  });

  describe('AC12 24 h attempts window', () => {
    test('counts every attempt in the last 24 h, including ones whose message later failed or was re-queued; not the -25 h one', async () => {
      const failedLater = await insertMsg({ leadId: 1, status: 'failed', errorCode: '63016' });
      const sent = await insertMsg({ leadId: 2, status: 'sent' });
      const old = await insertMsg({ leadId: 3, status: 'sent' });
      await q('INSERT INTO lead_whatsapp_attempts (messageId, attemptedAt) VALUES (?, NOW() - INTERVAL 1 HOUR)', [failedLater]);
      await q('INSERT INTO lead_whatsapp_attempts (messageId, attemptedAt) VALUES (?, NOW() - INTERVAL 2 HOUR)', [sent]);
      await q('INSERT INTO lead_whatsapp_attempts (messageId, attemptedAt) VALUES (?, NOW() - INTERVAL 25 HOUR)', [old]);
      expect(await Msg.getUsedLast24h()).toBe(2);

      // Retry re-queues the failed row in place; its attempt still counts
      await Msg.upsertMany([{ leadId: 1, campaignId: 1, contentSid: SID, status: 'queued', toNumber: '+919876543210' }]);
      expect((await rowOf(1, 1)).status).toBe('queued');
      expect(await Msg.getUsedLast24h()).toBe(2);
    });

    test('the window edge: 23 h 59 m is inside, 24 h 1 m is outside', async () => {
      const id = await insertMsg({ leadId: 1 });
      await q(`INSERT INTO lead_whatsapp_attempts (messageId, attemptedAt) VALUES (?, NOW() - INTERVAL '23:59' HOUR_MINUTE)`, [id]);
      await q(`INSERT INTO lead_whatsapp_attempts (messageId, attemptedAt) VALUES (?, NOW() - INTERVAL '24:01' HOUR_MINUTE)`, [id]);
      expect(await Msg.getUsedLast24h()).toBe(1);
    });

    test('markSending writes the sending status and exactly one attempt in one go; a second call writes nothing', async () => {
      const id = await insertMsg({ leadId: 1, status: 'queued' });
      expect(await Msg.markSending(id)).toBe(true);
      expect((await rowOf(1, 1)).status).toBe('sending');
      expect(await Msg.getUsedLast24h()).toBe(1);
      expect(await Msg.markSending(id)).toBe(false);
      expect(await Msg.getUsedLast24h()).toBe(1);
    });
  });

  describe('AC7 upsert guard', () => {
    const fresh = (leadId, extra = {}) => ({
      leadId, campaignId: 1, templateId: 2, contentSid: SID, contentVariables: '{"1":"new"}', toNumber: '+919000000000',
      status: 'queued', errorMessage: null, createdBy: 9, ...extra,
    });

    test('deferred and skipped rows (NULL errorCode) and ordinary failures are re-queued with the old Twilio fields cleared', async () => {
      await insertMsg({ leadId: 1, status: 'deferred', errorMessage: 'Daily limit reached' });
      await insertMsg({ leadId: 2, status: 'skipped', errorMessage: 'Already sent' });
      await insertMsg({
        leadId: 3, status: 'failed', errorCode: '21211', errorMessage: 'bad', twilioSid: 'SMold', twilioStatus: 'undelivered',
      });
      await insertMsg({ leadId: 4, status: 'failed', errorCode: 'NETWORK_BEFORE_DISPATCH', errorMessage: 'refused' });
      await insertMsg({ leadId: 5, status: 'failed', errorCode: 'HTTP_404', errorMessage: 'not found' }); // 4xx is not unknown
      await q(`UPDATE lead_whatsapp_messages SET sentAt = NOW() WHERE leadId = 3`);

      await Msg.upsertMany([1, 2, 3, 4, 5].map((id) => fresh(id)));

      for (const id of [1, 2, 3, 4, 5]) {
        expect(await rowOf(1, id)).toMatchObject({
          status: 'queued', errorCode: null, errorMessage: null, twilioSid: null, twilioStatus: null, sentAt: null,
          contentVariables: '{"1":"new"}', toNumber: '+919000000000', templateId: 2, createdBy: 9,
        });
      }
      expect(await q('SELECT COUNT(*) AS n FROM lead_whatsapp_messages')).toEqual([{ n: 5 }]); // updated in place
    });

    test.each([
      ['sent', {}],
      ['accepted', { twilioSid: 'SMx' }],
      ['sending', {}],
      ['queued', {}],
      ['failed', { errorCode: 'TIMEOUT' }],
      ['failed', { errorCode: 'UNKNOWN_OUTCOME' }],
      ['failed', { errorCode: 'NETWORK_AFTER_DISPATCH' }],
      ['failed', { errorCode: 'HTTP_502' }],
      ['failed', { errorCode: 'HTTP_500' }],
    ])('a %s row %j is left byte-identical', async (status, extra) => {
      await insertMsg({ leadId: 1, status, errorMessage: 'keep me', ...extra });
      const before = await rowOf(1, 1);
      await Msg.upsertMany([fresh(1)]);
      expect(await rowOf(1, 1)).toEqual(before);
    });

    test('one batch mixes inserts, re-evaluations and untouched rows', async () => {
      await insertMsg({ leadId: 1, status: 'sent', twilioSid: 'SMkeep' });
      await insertMsg({ leadId: 2, status: 'deferred' });
      await insertMsg({ leadId: 3, status: 'failed', errorCode: 'TIMEOUT' });
      const sentBefore = await rowOf(1, 1);
      const timeoutBefore = await rowOf(1, 3);

      await Msg.upsertMany([fresh(1), fresh(2), fresh(3), fresh(4, { status: 'deferred', errorMessage: 'Daily limit reached' })]);

      expect(await rowOf(1, 1)).toEqual(sentBefore);
      expect(await rowOf(1, 3)).toEqual(timeoutBefore);
      expect((await rowOf(1, 2)).status).toBe('queued');
      expect(await rowOf(1, 4)).toMatchObject({ status: 'deferred', errorMessage: 'Daily limit reached' });
    });

    test('the same lead with a different Content SID is a separate row', async () => {
      await insertMsg({ leadId: 1, status: 'sent' });
      await Msg.upsertMany([fresh(1, { contentSid: OTHER_SID })]);
      expect(await q('SELECT COUNT(*) AS n FROM lead_whatsapp_messages WHERE leadId = 1')).toEqual([{ n: 2 }]);
    });

    test('a long error message is cut to the column size by the model', async () => {
      await Msg.upsertMany([fresh(1, { status: 'skipped', errorMessage: 'x'.repeat(900) })]);
      expect((await rowOf(1, 1)).errorMessage).toHaveLength(500);
    });
  });

  describe('AC6 phone + SID blocking across campaigns', () => {
    test('accepted, sent and unknown-outcome failures block; plain failures, skipped, deferred and another SID do not', async () => {
      await insertMsg({ campaignId: 1, leadId: 1, toNumber: '+919000000001', status: 'accepted', twilioSid: 'SM1' });
      await insertMsg({ campaignId: 2, leadId: 2, toNumber: '+919000000002', status: 'sent' });
      await insertMsg({ campaignId: 3, leadId: 3, toNumber: '+919000000003', status: 'failed', errorCode: 'TIMEOUT' });
      await insertMsg({ campaignId: 3, leadId: 4, toNumber: '+919000000004', status: 'failed', errorCode: 'HTTP_503' });
      await insertMsg({ campaignId: 3, leadId: 5, toNumber: '+919000000005', status: 'failed', errorCode: '21211' });
      await insertMsg({ campaignId: 3, leadId: 6, toNumber: '+919000000006', status: 'skipped' });
      await insertMsg({ campaignId: 3, leadId: 7, toNumber: '+919000000007', status: 'deferred' });
      await insertMsg({ campaignId: 3, leadId: 8, toNumber: '+919000000008', status: 'sent', contentSid: OTHER_SID });

      const numbers = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `+91900000000${n}`);
      const blocked = await Msg.getBlockedKeys(numbers, [SID]);
      expect([...blocked].sort()).toEqual([1, 2, 3, 4].map((n) => `+91900000000${n}|${SID}`));
    });
  });

  describe('retry selection and run-start sweeps', () => {
    test('getRetryable returns deferred and ordinary failures only', async () => {
      await insertMsg({ leadId: 1, status: 'failed', errorCode: '21211' });
      await insertMsg({ leadId: 2, status: 'failed', errorCode: 'TIMEOUT' });
      await insertMsg({ leadId: 3, status: 'failed', errorCode: 'HTTP_502' });
      await insertMsg({ leadId: 4, status: 'deferred' });
      await insertMsg({ leadId: 5, status: 'sent' });
      await insertMsg({ leadId: 6, status: 'skipped' });
      await insertMsg({ leadId: 7, status: 'failed', errorCode: null });
      expect((await Msg.getRetryable(1)).map((r) => r.leadId)).toEqual([1, 4, 7]);
    });

    test('sweeps: queued -> deferred, sending -> failed UNKNOWN_OUTCOME; accepted rows with a SID are listed', async () => {
      await insertMsg({ campaignId: 1, leadId: 1, status: 'queued' });
      await insertMsg({ campaignId: 2, leadId: 2, status: 'sending' });
      await insertMsg({ campaignId: 3, leadId: 3, status: 'accepted', twilioSid: 'SMold' });
      await Msg.sweepQueued();
      await Msg.sweepSending();
      expect(await rowOf(1, 1)).toMatchObject({ status: 'deferred', errorMessage: 'Interrupted before send' });
      expect(await rowOf(2, 2)).toMatchObject({ status: 'failed', errorCode: 'UNKNOWN_OUTCOME' });
      expect((await Msg.getOldAccepted()).map((r) => r.twilioSid)).toEqual(['SMold']);
    });
  });

  describe('AC8 confirm and sentIds locking', () => {
    test('concurrent click-to-chat markSent calls keep every id (SELECT ... FOR UPDATE)', async () => {
      await q(`INSERT INTO lead_campaigns (id, name, contactIds, sentIds) VALUES (1, 'C', '[1,2,3,4,5,6,7,8]', '[]')`);
      await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((id) => LeadCampaign.markSent(1, id)));
      const [c] = await q('SELECT sentIds FROM lead_campaigns WHERE id = 1');
      expect(JSON.parse(c.sentIds).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    test('Twilio confirmations racing click-to-chat also keep both sets of ids', async () => {
      await q(`INSERT INTO lead_campaigns (id, name, contactIds, sentIds) VALUES (1, 'C', '[1,2,3,4,5,6]', '[]')`);
      for (const id of [1, 2, 3]) await insertLead(id);
      const ids = [];
      for (const id of [1, 2, 3]) ids.push(await insertMsg({ leadId: id, status: 'accepted', twilioSid: `SM${id}` }));
      await Promise.all([
        ...[1, 2, 3].map((leadId, i) => Msg.confirmSent({ id: ids[i], leadId, campaignId: 1 }, 'delivered')),
        ...[4, 5, 6].map((id) => LeadCampaign.markSent(1, id)),
      ]);
      const [c] = await q('SELECT sentIds FROM lead_campaigns WHERE id = 1');
      expect(JSON.parse(c.sentIds).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test('confirmSent: row sent, waSent = 1, New becomes Contacted, Interested stays, id added to sentIds', async () => {
      await q(`INSERT INTO lead_campaigns (id, name, contactIds, sentIds) VALUES (1, 'C', '[1,2]', '[]')`);
      await insertLead(1, { status: 'New' });
      await insertLead(2, { status: 'Interested' });
      const a = await insertMsg({ leadId: 1, status: 'accepted', twilioSid: 'SM1' });
      const b = await insertMsg({ leadId: 2, status: 'accepted', twilioSid: 'SM2' });

      expect(await Msg.confirmSent({ id: a, leadId: 1, campaignId: 1 }, 'delivered')).toBe(true);
      expect(await Msg.confirmSent({ id: b, leadId: 2, campaignId: 1 }, 'read')).toBe(true);

      expect(await rowOf(1, 1)).toMatchObject({ status: 'sent', twilioStatus: 'delivered' });
      expect((await q('SELECT status, waSent FROM leads WHERE id = 1'))[0]).toMatchObject({ status: 'Contacted', waSent: 1 });
      expect((await q('SELECT status, waSent FROM leads WHERE id = 2'))[0]).toMatchObject({ status: 'Interested', waSent: 1 });
      const [c] = await q('SELECT sentIds FROM lead_campaigns WHERE id = 1');
      expect(JSON.parse(c.sentIds).sort()).toEqual([1, 2]);
    });

    test('a deleted lead and campaign (AC16): the row is still committed as sent', async () => {
      const id = await insertMsg({ campaignId: 77, leadId: 99, status: 'accepted', twilioSid: 'SM1' });
      expect(await Msg.confirmSent({ id, leadId: 99, campaignId: 77 }, 'delivered')).toBe(true);
      expect(await rowOf(77, 99)).toMatchObject({ status: 'sent' });
    });

    test('a row that is no longer accepted is not confirmed and changes nothing', async () => {
      await insertLead(1);
      await q(`INSERT INTO lead_campaigns (id, name, contactIds, sentIds) VALUES (1, 'C', '[1]', '[]')`);
      const id = await insertMsg({ leadId: 1, status: 'failed', errorCode: '63016' });
      expect(await Msg.confirmSent({ id, leadId: 1, campaignId: 1 }, 'delivered')).toBe(false);
      expect((await q('SELECT waSent FROM leads WHERE id = 1'))[0].waSent).toBe(0);
      expect((await q('SELECT sentIds FROM lead_campaigns WHERE id = 1'))[0].sentIds).toBe('[]');
    });
  });

  describe('AC17 progress', () => {
    test('counts match the rows, a deleted lead has leadName null, failed and deferred rows come first, other campaigns are excluded', async () => {
      await insertLead(1, { name: 'Ravi' });
      await insertMsg({ leadId: 1, status: 'sent', twilioSid: 'SM1' });
      await insertMsg({ leadId: 2, status: 'failed', errorCode: '21211' }); // lead 2 was deleted
      await insertMsg({ leadId: 3, status: 'deferred' });
      await insertMsg({ campaignId: 9, leadId: 1, status: 'sent' });

      const out = await Msg.getProgress(1);
      expect(out.counts).toEqual({ queued: 0, sending: 0, accepted: 0, sent: 1, failed: 1, skipped: 0, deferred: 1 });
      expect(out.messages.map((m) => m.leadId)).toEqual([2, 3, 1]);
      const byLead = Object.fromEntries(out.messages.map((m) => [m.leadId, m]));
      expect(byLead[1].leadName).toBe('Ravi');
      expect(byLead[2].leadName).toBeNull();
      expect(Object.keys(byLead[1]).sort()).toEqual([
        'createdAt', 'errorCode', 'errorMessage', 'id', 'leadId', 'leadName', 'sentAt', 'status', 'toNumber', 'twilioSid', 'twilioStatus',
      ]);
    });
  });

  describe('progress in a campaign over 1000 rows', () => {
    test('old failed rows are still returned, retryable ones first', async () => {
      const row = (leadId, status, errorCode = null) => [leadId, 1, SID, status, errorCode];
      const rows = [row(1, 'failed', '21211'), row(2, 'failed', 'HTTP_201'), row(3, 'deferred')];
      for (let i = 4; i <= 1103; i += 1) rows.push(row(i, 'sent'));
      await pool.query('INSERT INTO lead_whatsapp_messages (leadId, campaignId, contentSid, status, errorCode) VALUES ?', [rows]);
      const { counts, messages } = await Msg.getProgress(1);
      expect(counts.sent).toBe(1100);
      expect(messages).toHaveLength(1000);
      expect(messages.slice(0, 4).map((m) => m.leadId)).toEqual([1, 2, 3, 1103]);
      expect((await Msg.getRetryable(1)).map((r) => r.leadId)).toEqual([1, 3]); // HTTP_201 is never resent
    });
  });

  describe('templates', () => {
    test('the SID round-trips through LeadTemplate create, update (including clear) and getById', async () => {
      const { LeadTemplate } = require('../../src/models/LeadCampaign.model');
      const id = await LeadTemplate.create({ name: 'T', content: 'Hi {{1}}', twilioContentSid: SID, createdBy: 1 });
      expect((await LeadTemplate.getById(id)).twilioContentSid).toBe(SID);
      expect((await LeadTemplate.update(id, { name: 'T2' })).twilioContentSid).toBe(SID);
      const cleared = await LeadTemplate.update(id, { twilioContentSid: null });
      expect(cleared).toMatchObject({ name: 'T2', twilioContentSid: null, message: 'Hi {{1}}' });
      expect(await LeadTemplate.update(987654, { name: 'x' })).toBeNull();
    });

    test('saveSynced adds, updates, marks removed, and leaves templates without a SID alone (spec 0003)', async () => {
      const { LeadTemplate } = require('../../src/models/LeadCampaign.model');
      await q('DELETE FROM lead_templates');
      const sid = (c) => `HX${c.repeat(32)}`;
      const mine = await LeadTemplate.create({ name: 'My name', content: 'typed', twilioContentSid: sid('A') });
      const gone = await LeadTemplate.create({ name: 'Gone', content: 'x', twilioContentSid: sid('b') });
      const local = await LeadTemplate.create({ name: 'Local', content: 'y' });
      const list = [
        { sid: sid('a'), name: 'svr_welcome', content: 'Hello {{1}}', status: 'pending', supported: true },
        { sid: sid('c'), name: 'offer', content: 'W240 {{1}}', status: 'approved', supported: true },
        { sid: sid('d'), name: 'card', content: '', status: 'approved', supported: false },
      ];
      expect(await LeadTemplate.saveSynced(list, 1)).toEqual({ added: 1, updated: 1, removed: 1 });
      expect(await LeadTemplate.getById(mine)).toMatchObject({ name: 'My name', content: 'Hello {{1}}', twilioStatus: 'pending' });
      expect(await LeadTemplate.getById(gone)).toMatchObject({ content: 'x', twilioStatus: 'deleted' });
      expect(await LeadTemplate.getById(local)).toMatchObject({ content: 'y', twilioStatus: null });
      expect(await q('SELECT name, twilioStatus FROM lead_templates WHERE twilioContentSid = ?', [sid('c')])).toEqual([{ name: 'offer', twilioStatus: 'approved' }]);

      // Again: nothing is added twice; the approval arrives.
      list[0].status = 'approved';
      expect(await LeadTemplate.saveSynced(list, 1)).toMatchObject({ added: 0, updated: 2 });
      expect((await LeadTemplate.getById(mine)).twilioStatus).toBe('approved');

      // The same SID keeps the status; another SID clears it.
      expect((await LeadTemplate.update(mine, { name: 'N', twilioContentSid: sid('A') })).twilioStatus).toBe('approved');
      expect((await LeadTemplate.update(mine, { twilioContentSid: sid('e') })).twilioStatus).toBeNull();
    });
  });
});
