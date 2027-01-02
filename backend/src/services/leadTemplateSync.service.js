/**
 * "Sync templates" (spec 0003): copies the WhatsApp templates and their approval status from Twilio
 * into lead_templates. It only reads from Twilio; no message is sent.
 */
const NotificationService = require('./notificationService');
const { LeadTemplate } = require('../models/LeadCampaign.model');

const placeholders = (text) => new Set([...String(text).matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])));

// Twilio's docs don't show this field's exact shape, so accept an object, { whatsapp: {...} } or a list.
const approvalStatus = (item) => {
  const raw = item.approval_requests;
  const approval = Array.isArray(raw) ? raw[0] : (raw?.whatsapp || raw);
  return String(approval?.status || 'unsubmitted').toLowerCase().slice(0, 20);
};

// One Twilio template -> the fields we store.
const toTemplate = (item) => {
  const types = item.types || {};
  const content = Object.values(types).map((t) => t?.body).find((b) => typeof b === 'string' && b.trim() !== '') || '';
  // The send screen only asks for variables it finds in the text, so one hidden in an image link can't be filled.
  const inText = placeholders(content);
  const allInText = [...placeholders(JSON.stringify(types))].every((n) => inText.has(n));
  return {
    sid: item.sid,
    name: String(item.friendly_name || item.sid).slice(0, 255),
    content,
    status: approvalStatus(item),
    supported: content !== '' && allInText,
  };
};

const run = async (cfg, userId) => {
  // Everything is loaded before anything is saved, so a failure half way changes nothing.
  const templates = (await NotificationService.listContentTemplates(cfg)).map(toTemplate);
  const saved = await LeadTemplate.saveSynced(templates, userId);
  return { total: templates.length, ...saved, skipped: templates.filter((t) => !t.supported).length };
};

// Two clicks at the same time share one sync, so a new template is not added twice.
let current = null;
const syncTemplates = (cfg, userId) => {
  if (!current) current = run(cfg, userId).finally(() => { current = null; });
  return current;
};

module.exports = { syncTemplates };
