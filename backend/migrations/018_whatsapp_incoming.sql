-- Incoming WhatsApp messages, and people who replied STOP (spec 0003).
-- Idempotent: also applies cleanly after create-tables.js, which already has these objects.

-- A lead who answered us. Same list as LEAD_STATUSES in Lead.model.js and the frontend's leadService.js.
ALTER TABLE leads MODIFY COLUMN status
  ENUM('New','Contacted','Replied','Interested','Not Interested','Converted')
  NOT NULL DEFAULT 'New';

-- Customer.model.js needs this column, but no earlier script creates it, so a fresh database didn't have it.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS isDeleted TINYINT(1) DEFAULT 0;

-- One row per phone number. Kept apart from leads, so a STOP is remembered after the lead is deleted.
CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  phone VARCHAR(20) PRIMARY KEY,
  name VARCHAR(255) NULL,
  optedOut TINYINT(1) NOT NULL DEFAULT 0,
  optedOutAt TIMESTAMP NULL DEFAULT NULL,
  lastInboundAt TIMESTAMP NULL DEFAULT NULL,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- twilioSid is unique, so a message Twilio delivers twice is saved once.
CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(20) NOT NULL,
  direction ENUM('inbound','outbound') NOT NULL,
  body TEXT NULL,
  mediaUrl VARCHAR(500) NULL,
  twilioSid VARCHAR(34) NULL,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_wm_twilio_sid (twilioSid),
  KEY idx_wm_phone (phone, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
