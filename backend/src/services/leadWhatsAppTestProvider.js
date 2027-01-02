/**
 * Fake WhatsApp sender for Lead Manager test mode (spec 0002). It has the same two functions as the Twilio
 * sender in notificationService.js, but makes NO network calls. The last 4 digits of the phone pick the result:
 *   0001 invalid number · 0002 accepted, then undelivered · 0003 timeout (outcome unknown)
 *   0004 wrong sender (a setup error, so the run stops) · anything else is delivered
 */
const crypto = require('crypto');

const UNDELIVERED_PREFIX = 'TEST-UNDELIVERED-';

const SEND_ERRORS = {
  '0001': { code: '21211', httpStatus: 400, message: "Test: invalid 'To' phone number" },
  '0003': { code: 'TIMEOUT', httpStatus: null, message: 'Test: Twilio request timed out' },
  '0004': { code: '63007', httpStatus: 400, message: 'Test: no WhatsApp sender with this From address' },
};

const randomId = () => crypto.randomBytes(6).toString('hex');

const sendWhatsAppTemplate = async (to) => {
  const last4 = String(to).slice(-4);
  const failure = SEND_ERRORS[last4];
  if (failure) throw Object.assign(new Error(failure.message), { code: failure.code, httpStatus: failure.httpStatus });
  return { sid: `${last4 === '0002' ? UNDELIVERED_PREFIX : 'TEST-'}${randomId()}`, status: 'queued' };
};

// The result is part of the id, so it is still right after a server restart.
const getMessageStatus = async (sid) => (String(sid).startsWith(UNDELIVERED_PREFIX)
  ? { status: 'undelivered', errorCode: 63049, errorMessage: 'Test: message not delivered' }
  : { status: 'delivered', errorCode: null, errorMessage: null });

module.exports = { sendWhatsAppTemplate, getMessageStatus };
