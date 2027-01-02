/**
 * Opt-in real-database suite for incoming WhatsApp messages (RUN_DB_TESTS=1). Like the other suites here, it builds a
 * THROWAWAY local database, refuses a non-local DB_HOST, and drops the database afterwards.
 */
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

jest.mock('../../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const suite = process.env.RUN_DB_TESTS === '1' ? describe : describe.skip;
const BACKEND = path.join(__dirname, '..', '..');
const DB_NAME = `svr_wa_inbox_${process.pid}_${Date.now()}`;
const PHONE = '+919876543210';

suite('incoming WhatsApp messages on a real database (throwaway DB)', () => {
  let admin;
  let pool;
  let Inbox;
  let sid = 0;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const receive = (over = {}) => Inbox.saveInbound({
    phone: PHONE, name: 'Ravi', body: 'Hi', mediaUrl: null, sid: `SM${(sid += 1)}`, ownerPhone: '+919000728565', ...over,
  });
  const addLead = (over = {}) => q('INSERT INTO leads SET ?', [{ name: 'Lead', phone: '9876543210', normalizedPhone: '919876543210', status: 'New', ...over }]);
  const statuses = async () => (await q('SELECT status FROM leads ORDER BY id')).map((r) => r.status);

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
    process.env.DB_NAME = DB_NAME;
    pool = require('../../src/config/database').promisePool;
    Inbox = require('../../src/models/WhatsAppInbox.model');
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

  beforeEach(async () => {
    for (const t of ['whatsapp_messages', 'whatsapp_contacts', 'leads', 'customers']) await q(`DELETE FROM ${t}`);
  });

  test('a reply is saved and moves New and Contacted to Replied, and no other status', async () => {
    for (const status of ['New', 'Contacted', 'Interested', 'Not Interested', 'Converted']) await addLead({ status });
    await addLead({ phone: '9000000001', normalizedPhone: '919000000001' });
    const out = await receive({ body: 'Price? 🙂', mediaUrl: 'https://m/1' });
    expect(out).toMatchObject({ duplicate: false, isOwner: false, keyword: null });
    expect(await statuses()).toEqual(['Replied', 'Replied', 'Interested', 'Not Interested', 'Converted', 'New']);
    expect(await q('SELECT phone, direction, body, mediaUrl FROM whatsapp_messages')).toEqual([
      { phone: PHONE, direction: 'inbound', body: 'Price? 🙂', mediaUrl: 'https://m/1' },
    ]);
    const [contact] = await q('SELECT name, optedOut, lastInboundAt FROM whatsapp_contacts');
    expect(contact).toMatchObject({ name: 'Ravi', optedOut: 0, lastInboundAt: expect.any(Date) });
  });

  test('a lead typed in by hand, with no normalised phone, is matched too', async () => {
    await addLead({ phone: '+91 98765-43210', normalizedPhone: null });
    await receive();
    expect(await statuses()).toEqual(['Replied']);
  });

  test('an unknown number becomes one lead, even when two messages arrive together', async () => {
    await Promise.all([receive(), receive()]);
    const leads = await q('SELECT name, phone, normalizedPhone, source, status FROM leads');
    expect(leads).toEqual([{ name: 'Ravi', phone: PHONE, normalizedPhone: '919876543210', source: 'WhatsApp', status: 'Replied' }]);
    expect(await q('SELECT COUNT(*) AS n FROM whatsapp_messages')).toEqual([{ n: 2 }]);
  });

  test('a customer with no lead does not get one', async () => {
    await q("INSERT INTO customers (customerId, name, type, contactNumber, area) VALUES ('CUST-1', 'Ravi Stores', 'Retail', '9876543210', 'Vizag')");
    await receive();
    expect(await statuses()).toEqual([]);
  });

  test('the same message delivered twice is saved once and changes nothing', async () => {
    await receive({ sid: 'SMsame', body: 'STOP' });
    await receive({ body: 'START' });
    expect(await receive({ sid: 'SMsame', body: 'STOP' })).toMatchObject({ duplicate: true });
    expect((await Inbox.getOptedOut([PHONE])).size).toBe(0);
    expect(await q('SELECT COUNT(*) AS n FROM whatsapp_messages')).toEqual([{ n: 2 }]);
  });

  test.each(['STOP', 'stop', ' Stop. ', 'UNSUBSCRIBE', 'unsubscribe'])('%p opts the phone out, and is not treated as a reply', async (body) => {
    await addLead();
    expect(await receive({ body })).toMatchObject({ keyword: 'stop' });
    expect([...(await Inbox.getOptedOut([PHONE, '+919000000001']))]).toEqual([PHONE]);
    expect(await statuses()).toEqual(['New']);
  });

  test.each(['please stop by tomorrow', "don't stop", 'start the order'])('%p is an ordinary message', async (body) => {
    expect(await receive({ body })).toMatchObject({ keyword: null });
    expect((await Inbox.getOptedOut([PHONE])).size).toBe(0);
  });

  test('STOP survives deleting the lead and ordinary replies; START undoes it', async () => {
    await addLead();
    await receive({ body: 'STOP' });
    await q('DELETE FROM leads');
    await receive({ body: 'Hello' });
    expect((await Inbox.getOptedOut([PHONE])).size).toBe(1);
    expect(await receive({ body: 'Start' })).toMatchObject({ keyword: 'start' });
    expect((await Inbox.getOptedOut([PHONE])).size).toBe(0);
  });

  test('STOP from an unknown number is remembered without creating a lead', async () => {
    await receive({ body: 'STOP' });
    expect(await statuses()).toEqual([]);
    expect((await Inbox.getOptedOut([PHONE])).size).toBe(1);
  });

  test("the owner's own messages are saved, but never make a lead", async () => {
    expect(await receive({ phone: '+919000728565' })).toMatchObject({ isOwner: true });
    expect(await statuses()).toEqual([]);
    expect(await q('SELECT COUNT(*) AS n FROM whatsapp_messages')).toEqual([{ n: 1 }]);
  });

  test('getOptedOut with no numbers asks for nothing', async () => {
    expect((await Inbox.getOptedOut([])).size).toBe(0);
  });
});
