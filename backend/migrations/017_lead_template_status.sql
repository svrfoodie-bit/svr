-- Lead Manager: WhatsApp approval status of a template, filled in by "Sync templates" (spec 0003).
-- NULL = never synced. Idempotent: create-tables.js already has this column.
ALTER TABLE lead_templates ADD COLUMN IF NOT EXISTS twilioStatus VARCHAR(20) NULL DEFAULT NULL;
