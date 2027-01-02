/**
 * Notification Service — WhatsApp & SMS via Twilio REST API
 * Uses native fetch (Node 18+). No Twilio SDK needed.
 */
const logger = require('../config/logger');
const AutomationSettings = require('../models/AutomationSettings.model');
const Settings = require('../models/Settings.model');
const WhatsAppInbox = require('../models/WhatsAppInbox.model');

const TWILIO_TIMEOUT_MS = 15000;
const CONTENT_API = 'https://content.twilio.com/';
const MAX_CONTENT_PAGES = 100; // 10,000 templates; WhatsApp allows at most 6,000
// Node/undici surface these when the request never left this machine.
const BEFORE_DISPATCH_CODES = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'];

class NotificationService {
  /**
   * Send a WhatsApp message via Twilio
   * @param {string} to   - 10-digit Indian mobile e.g. "9876543210"
   * @param {string} body - Message text
   * @param {object} cfg  - { accountSid, authToken, from }
   */
  static async sendWhatsApp(to, body, cfg) {
    const phone = to.replace(/\D/g, '');
    const formattedTo = `whatsapp:+91${phone.slice(-10)}`;
    const from = cfg.from.startsWith('whatsapp:') ? cfg.from : `whatsapp:${cfg.from}`;

    const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`;
    const creds = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');

    const params = new URLSearchParams({ From: from, To: formattedTo, Body: body });
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const json = await res.json();
    if (!res.ok) throw new Error(json.message || `Twilio error ${res.status}`);
    return json.sid;
  }

  /**
   * Call the Twilio REST API with a 15 s timeout and classify every failure.
   * Thrown errors carry `.code` and `.httpStatus` (spec 0001 §4.1):
   *   - the Twilio `code` for a 4xx (falls back to HTTP_<status> when there is none)
   *   - HTTP_<status> for any 5xx, or when the body is not JSON
   *   - TIMEOUT
   *   - NETWORK_BEFORE_DISPATCH (DNS / connection refused: nothing was sent) or NETWORK_AFTER_DISPATCH
   * The auth header and token are never logged.
   */
  static async _twilioRequest(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TWILIO_TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await fetch(url, { ...options, signal: controller.signal });
      text = await res.text();
    } catch (err) {
      const e = new Error(err && err.name === 'AbortError' ? 'Twilio request timed out' : 'Twilio request failed');
      if (err && err.name === 'AbortError') {
        e.code = 'TIMEOUT';
      } else {
        const sysCode = (err && err.cause && err.cause.code) || (err && err.code);
        e.code = BEFORE_DISPATCH_CODES.includes(sysCode) ? 'NETWORK_BEFORE_DISPATCH' : 'NETWORK_AFTER_DISPATCH';
      }
      e.httpStatus = null;
      throw e;
    } finally {
      clearTimeout(timer);
    }

    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }

    if (!res.ok) {
      const e = new Error((json && json.message) || `Twilio error ${res.status}`);
      e.httpStatus = res.status;
      e.code = res.status >= 500 || !json || typeof json !== 'object' || json.code == null
        ? `HTTP_${res.status}`
        : String(json.code);
      throw e;
    }
    if (!json || typeof json !== 'object') {
      const e = new Error(`Twilio returned a non-JSON response (${res.status})`);
      e.httpStatus = res.status;
      e.code = `HTTP_${res.status}`;
      throw e;
    }
    return json;
  }

  /**
   * Send an approved WhatsApp Content Template via Twilio.
   * @param {string} to           - "+91XXXXXXXXXX"
   * @param {string} contentSid   - "HX" + 32 hex
   * @param {object} variables    - { "1": "...", "2": "..." }
   * @param {object} cfg          - { accountSid, authToken, from }
   * @returns {Promise<{sid: string, status: string}>}
   */
  static async sendWhatsAppTemplate(to, contentSid, variables, cfg) {
    const from = cfg.from.startsWith('whatsapp:') ? cfg.from : `whatsapp:${cfg.from}`;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`;
    const creds = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');
    const params = new URLSearchParams({
      From: from,
      To: `whatsapp:${to}`,
      ContentSid: contentSid,
      ContentVariables: JSON.stringify(variables || {}),
    });
    const json = await NotificationService._twilioRequest(url, {
      method: 'POST',
      headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    // A 2xx without a sid: Twilio may have sent it, so it must never be treated as retryable.
    if (!json.sid) {
      const e = new Error('Twilio accepted the request but returned no message SID');
      e.code = 'UNKNOWN_OUTCOME';
      throw e;
    }
    return { sid: json.sid, status: json.status };
  }

  /**
   * Fetch the current delivery status of a sent message (safe to repeat).
   * @returns {Promise<{status: string, errorCode: (number|string|null), errorMessage: (string|null)}>}
   */
  static async getMessageStatus(sid, cfg) {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages/${encodeURIComponent(sid)}.json`;
    const creds = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');
    const json = await NotificationService._twilioRequest(url, {
      method: 'GET',
      headers: { Authorization: `Basic ${creds}` },
    });
    return {
      status: json.status,
      errorCode: json.error_code ?? null,
      errorMessage: json.error_message ?? null,
    };
  }

  /**
   * List every Content Template with its WhatsApp approval status (read-only).
   * @returns {Promise<object[]>} Twilio's own records, from all pages
   */
  static async listContentTemplates(cfg) {
    const creds = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');
    const items = [];
    let url = `${CONTENT_API}v1/ContentAndApprovals?PageSize=100`;
    for (let page = 0; url; page += 1) {
      // The next link comes from the reply: never send the credentials to another host, and never loop forever.
      if (!url.startsWith(CONTENT_API) || page >= MAX_CONTENT_PAGES) throw new Error('Unexpected page link in the template list');
      const json = await NotificationService._twilioRequest(url, {
        method: 'GET',
        headers: { Authorization: `Basic ${creds}` },
      });
      if (!Array.isArray(json.contents)) throw new Error('Unexpected reply to the template list');
      items.push(...json.contents);
      url = json.meta?.next_page_url || null;
    }
    return items;
  }

  /**
   * Send an SMS via Twilio
   */
  static async sendSMS(to, body, cfg) {
    const phone = to.replace(/\D/g, '');
    const formattedTo = `+91${phone.slice(-10)}`;

    const url = `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`;
    const creds = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');

    const params = new URLSearchParams({ From: cfg.smsFrom, To: formattedTo, Body: body });
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const json = await res.json();
    if (!res.ok) throw new Error(json.message || `Twilio error ${res.status}`);
    return json.sid;
  }

  /**
   * High-level notify — reads settings from DB and dispatches
   * @param {string} phone   - 10-digit mobile
   * @param {string} message - text
   * @param {string} channel - 'whatsapp' | 'sms' | 'both'
   */
  static async notify(phone, message, channel = 'whatsapp') {
    const settings = await AutomationSettings.getAll();
    const cfg = {
      accountSid: settings.twilio_account_sid,
      authToken:  settings.twilio_auth_token,
      from:       settings.twilio_whatsapp_from,
      smsFrom:    settings.twilio_sms_from,
    };

    if (!cfg.accountSid || !cfg.authToken) {
      throw new Error('Twilio credentials not configured in Automation Settings');
    }

    // Never message someone who replied STOP.
    const to = `+91${String(phone).replace(/\D/g, '').slice(-10)}`;
    if ((await WhatsAppInbox.getOptedOut([to])).has(to)) {
      throw new Error('Not sent: this number replied STOP');
    }

    const results = [];
    if (channel === 'whatsapp' || channel === 'both') {
      const sid = await NotificationService.sendWhatsApp(phone, message, cfg);
      results.push({ channel: 'whatsapp', sid });
      logger.info(`WhatsApp sent to ${phone}: ${sid}`);
    }
    if (channel === 'sms' || channel === 'both') {
      const sid = await NotificationService.sendSMS(phone, message, cfg);
      results.push({ channel: 'sms', sid });
      logger.info(`SMS sent to ${phone}: ${sid}`);
    }
    return results;
  }

  /**
   * Test connectivity — sends a test message to owner phone
   */
  static async sendTest(phone) {
    const companyName = await Settings.getCompanyName();
    const msg = `✅ ${companyName} — Test message from Automation System. Notifications are working! (${new Date().toLocaleString('en-IN')})`;
    return NotificationService.notify(phone, msg, 'whatsapp');
  }
}

module.exports = NotificationService;
