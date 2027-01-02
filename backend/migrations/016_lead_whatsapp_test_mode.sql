-- Lead Manager WhatsApp test mode (spec 0002). Test sends use their own tables, so they can never mix with
-- real ones. Keep both tables identical to lead_whatsapp_messages / lead_whatsapp_attempts (migration 015).
-- Idempotent: also applies cleanly after create-tables.js, which already has these tables.
CREATE TABLE IF NOT EXISTS lead_whatsapp_test_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  leadId INT NOT NULL, campaignId INT NOT NULL, templateId INT NULL,
  contentSid VARCHAR(34) NOT NULL, contentVariables TEXT NULL, toNumber VARCHAR(16) NULL,
  status ENUM('queued','sending','accepted','sent','failed','skipped','deferred') NOT NULL DEFAULT 'queued',
  twilioStatus VARCHAR(20) NULL, errorCode VARCHAR(30) NULL, errorMessage VARCHAR(500) NULL,
  twilioSid VARCHAR(34) NULL, createdBy INT NULL,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sentAt TIMESTAMP NULL DEFAULT NULL,
  UNIQUE KEY uq_lwm_campaign_lead_sid (campaignId, leadId, contentSid),
  KEY idx_lwm_to_sid (toNumber, contentSid),
  KEY idx_lwm_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS lead_whatsapp_test_attempts (
  id INT AUTO_INCREMENT PRIMARY KEY, messageId INT NOT NULL,
  attemptedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_lwa_attempted (attemptedAt)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Sending starts in test mode; an Admin switches it to 'live' in Automation Settings.
INSERT IGNORE INTO automation_settings (settingKey, settingValue) VALUES ('lead_whatsapp_mode', 'test');
