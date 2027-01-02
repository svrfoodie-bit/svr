const express = require('express');
const TwilioWebhookController = require('../controllers/twilioWebhook.controller');
const { verifyTwilioSignature } = require('../middleware/twilioSignature');

const router = express.Router();

// Called by Twilio, not by our frontend: no login, but every request must carry Twilio's signature.
router.post('/incoming', verifyTwilioSignature, TwilioWebhookController.incoming);

module.exports = router;
