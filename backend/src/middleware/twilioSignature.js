const twilio = require('twilio');
const AutomationSettings = require('../models/AutomationSettings.model');
const logger = require('../config/logger');

/**
 * Lets a request through only if Twilio really sent it. Our webhooks have no login, so without this check
 * anyone who finds the address could send fake messages.
 *
 * Twilio signs the full public address plus the form fields with our Auth Token. We can't read the public
 * address from the request (ngrok / Render sit in front of us), so it comes from PUBLIC_BASE_URL.
 */
const verifyTwilioSignature = async (req, res, next) => {
  try {
    // For local testing only: production always checks.
    if (process.env.TWILIO_SKIP_SIGNATURE === 'true' && process.env.NODE_ENV !== 'production') return next();

    const reject = (reason) => {
      logger.warn(`Twilio webhook refused: ${reason}`);
      return res.status(403).json({ success: false, message: 'Invalid Twilio signature' });
    };

    const signature = req.get('X-Twilio-Signature');
    if (!signature) return reject('no signature');
    const baseUrl = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return reject('PUBLIC_BASE_URL is not set in .env');
    const authToken = String((await AutomationSettings.get('twilio_auth_token')) || '').trim();
    if (!authToken) return reject('no Auth Token is saved in Automation Settings');

    if (!twilio.validateRequest(authToken, signature, baseUrl + req.originalUrl, req.body || {})) {
      return reject('wrong signature (check PUBLIC_BASE_URL and the Auth Token)');
    }
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = { verifyTwilioSignature };
