const AutomationSettings = require('../models/AutomationSettings.model');
const { normalisePhone } = require('../models/Lead.model');
const WhatsAppInbox = require('../models/WhatsAppInbox.model');
const logger = require('../config/logger');

// An empty answer: "received, and don't send anything back to the customer".
const sendEmptyTwiml = (res) => res.type('text/xml').send('<Response></Response>');

class TwilioWebhookController {
  // A customer sent a WhatsApp message to our business number.
  async incoming(req, res, next) {
    try {
      const { From, Body, MessageSid, ProfileName, NumMedia, MediaUrl0 } = req.body;

      const phone = /^whatsapp:(\+\d{8,15})$/.exec(From || '')?.[1];
      if (!phone || !MessageSid) {
        logger.warn(`WhatsApp message ${MessageSid || '(no id)'} has no usable phone number, so it was not saved`);
        return sendEmptyTwiml(res);
      }

      const hasMedia = Number(NumMedia) > 0;
      const ownerDigits = normalisePhone((await AutomationSettings.get('owner_phone')) || '');
      await WhatsAppInbox.saveInbound({
        phone,
        name: String(ProfileName || '').trim().slice(0, 255) || null,
        body: Body || (hasMedia ? '[media]' : '[no text]'),
        mediaUrl: hasMedia ? MediaUrl0 || null : null,
        sid: MessageSid,
        ownerPhone: ownerDigits ? `+${ownerDigits}` : null,
      });
      sendEmptyTwiml(res);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = new TwilioWebhookController();
