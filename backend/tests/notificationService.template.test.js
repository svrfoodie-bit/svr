jest.mock('../src/config/database', () => ({ promisePool: { query: jest.fn() } }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const NotificationService = require('../src/services/notificationService');

const SID = `HX${'a'.repeat(32)}`;
const cfg = { accountSid: 'ACtest', authToken: 'secret-token', from: 'whatsapp:+14155238886' };

// A fetch Response stand-in: object bodies are JSON, string bodies are returned verbatim.
const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

beforeEach(() => { global.fetch = jest.fn(); });
afterEach(() => { jest.useRealTimers(); });

describe('sendWhatsAppTemplate request (AC5 form body)', () => {
  test('posts From / To / ContentSid / ContentVariables with Basic auth and returns sid + status', async () => {
    global.fetch.mockResolvedValue(reply(201, { sid: 'SM1', status: 'queued' }));
    const out = await NotificationService.sendWhatsAppTemplate('+919876543210', SID, { 1: 'there', 2: '₹850/kg' }, cfg);

    expect(out).toEqual({ sid: 'SM1', status: 'queued' });
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json');
    expect(opts.method).toBe('POST');
    expect(opts.headers.Authorization).toBe(`Basic ${Buffer.from('ACtest:secret-token').toString('base64')}`);
    const form = new URLSearchParams(opts.body);
    expect(form.get('To')).toBe('whatsapp:+919876543210');
    expect(form.get('From')).toBe('whatsapp:+14155238886');
    expect(form.get('ContentSid')).toBe(SID);
    expect(form.get('ContentVariables')).toBe('{"1":"there","2":"₹850/kg"}');
    expect(form.has('Body')).toBe(false);
  });

  test('a From without the whatsapp: prefix gets it', async () => {
    global.fetch.mockResolvedValue(reply(201, { sid: 'SM1', status: 'queued' }));
    await NotificationService.sendWhatsAppTemplate('+919876543210', SID, {}, { ...cfg, from: '+14155238886' });
    expect(new URLSearchParams(global.fetch.mock.calls[0][1].body).get('From')).toBe('whatsapp:+14155238886');
  });

  test('passes an abort signal so the 15 s timeout can cancel the call', async () => {
    global.fetch.mockResolvedValue(reply(201, { sid: 'SM1', status: 'queued' }));
    await NotificationService.sendWhatsAppTemplate('+919876543210', SID, {}, cfg);
    expect(global.fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('sendWhatsAppTemplate error codes (AC10)', () => {
  const failure = async () => {
    try {
      await NotificationService.sendWhatsAppTemplate('+919876543210', SID, {}, cfg);
    } catch (e) { return e; }
    throw new Error('expected a rejection');
  };

  test('a 4xx carries the Twilio code (sync rejection 21211)', async () => {
    global.fetch.mockResolvedValue(reply(400, { code: 21211, message: 'Invalid To number' }));
    const e = await failure();
    expect(e.code).toBe('21211');
    expect(e.httpStatus).toBe(400);
    expect(e.message).toBe('Invalid To number');
  });

  test('401 carries 20003 and 429 carries 20429', async () => {
    global.fetch.mockResolvedValueOnce(reply(401, { code: 20003, message: 'Authenticate' }));
    expect((await failure()).code).toBe('20003');
    global.fetch.mockResolvedValueOnce(reply(429, { code: 20429, message: 'Too many requests' }));
    const e = await failure();
    expect(e.code).toBe('20429');
    expect(e.httpStatus).toBe(429);
  });

  test('a 502 with a non-JSON body is HTTP_502', async () => {
    global.fetch.mockResolvedValue(reply(502, '<html>Bad gateway</html>'));
    const e = await failure();
    expect(e.code).toBe('HTTP_502');
    expect(e.httpStatus).toBe(502);
  });

  test('a 5xx is HTTP_<status> even when the body carries a Twilio code', async () => {
    global.fetch.mockResolvedValue(reply(500, { code: 20500, message: 'Internal' }));
    expect((await failure()).code).toBe('HTTP_500');
  });

  test('a 2xx that is not JSON is HTTP_<status>', async () => {
    global.fetch.mockResolvedValue(reply(200, 'ok'));
    expect((await failure()).code).toBe('HTTP_200');
  });

  test('a 2xx without a message sid is an unknown outcome, not a success', async () => {
    global.fetch.mockResolvedValue(reply(201, { status: 'queued' }));
    expect((await failure()).code).toBe('UNKNOWN_OUTCOME');
  });

  test('the 15 s timeout aborts the request and gives TIMEOUT', async () => {
    jest.useFakeTimers();
    global.fetch.mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    }));
    const pending = failure();
    await jest.advanceTimersByTimeAsync(14999);
    let settled = false;
    pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(2);
    expect((await pending).code).toBe('TIMEOUT');
  });

  test.each(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'])('%s is NETWORK_BEFORE_DISPATCH', async (sysCode) => {
    const err = new TypeError('fetch failed');
    err.cause = { code: sysCode };
    global.fetch.mockRejectedValue(err);
    expect((await failure()).code).toBe('NETWORK_BEFORE_DISPATCH');
  });

  test('any other network error is NETWORK_AFTER_DISPATCH', async () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNRESET' };
    global.fetch.mockRejectedValue(err);
    expect((await failure()).code).toBe('NETWORK_AFTER_DISPATCH');
  });

  test('the token never appears in the error', async () => {
    global.fetch.mockResolvedValue(reply(401, { code: 20003, message: 'Authenticate' }));
    const e = await failure();
    expect(JSON.stringify({ m: e.message, c: e.code, s: e.stack })).not.toContain('secret-token');
  });
});

describe('getMessageStatus', () => {
  test('GETs the message and maps status and error fields', async () => {
    global.fetch.mockResolvedValue(reply(200, { status: 'undelivered', error_code: 63016, error_message: 'Failed' }));
    const out = await NotificationService.getMessageStatus('SM123', cfg);
    expect(out).toEqual({ status: 'undelivered', errorCode: 63016, errorMessage: 'Failed' });
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages/SM123.json');
    expect(opts.method).toBe('GET');
    expect(opts.headers.Authorization).toMatch(/^Basic /);
  });

  test('missing error fields come back null', async () => {
    global.fetch.mockResolvedValue(reply(200, { status: 'delivered' }));
    expect(await NotificationService.getMessageStatus('SM123', cfg))
      .toEqual({ status: 'delivered', errorCode: null, errorMessage: null });
  });

  test('errors use the same codes (5xx, timeout)', async () => {
    global.fetch.mockResolvedValue(reply(503, 'down'));
    await expect(NotificationService.getMessageStatus('SM123', cfg)).rejects.toMatchObject({ code: 'HTTP_503' });
  });
});
