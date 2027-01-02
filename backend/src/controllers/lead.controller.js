const Lead = require('../models/Lead.model');
const { LeadCampaign, LeadTemplate } = require('../models/LeadCampaign.model');
const AutomationSettings = require('../models/AutomationSettings.model');
const LeadWhatsApp = require('../services/leadWhatsApp.service');
const { syncTemplates } = require('../services/leadTemplateSync.service');
const logger = require('../config/logger');

const { LEAD_STATUSES } = Lead;

const invalidStatus = (status) =>
  status !== undefined && status !== null && !LEAD_STATUSES.includes(status);

const rejectStatus = (res) =>
  res.status(400).json({ success: false, message: `Status must be one of: ${LEAD_STATUSES.join(', ')}` });

// 'Converted' means a customer exists for this lead, so only convertToCustomer()
// may set it, and a converted lead keeps it. Picking it by hand used to leave
// "Converted" leads with no customer behind them.
const USE_CONVERT = 'Use Convert to Customer to mark a lead Converted';
const STATUS_LOCKED = 'This lead is already a customer; its status cannot be changed';

const CONTENT_SID_RE = /^HX[0-9a-fA-F]{32}$/;
const BAD_CONTENT_SID = 'Twilio Content SID must look like HX followed by 32 hex characters';

// Returns { value } (a SID, or null to store/clear NULL; undefined = field not sent) or { error }.
const readContentSid = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' || !CONTENT_SID_RE.test(raw)) return { error: BAD_CONTENT_SID };
  return { value: raw };
};

const NOT_APPROVED = 'WhatsApp has not approved this template yet. Click "Sync templates" to check again.';
const MODE_CHANGED = 'The WhatsApp mode has changed. Reload the page and try again.';

// { mode, cfg }: cfg is null when Twilio is not fully set up. Test mode doesn't need it.
const whatsAppSetup = async () => {
  const settings = await AutomationSettings.getAll();
  const mode = LeadWhatsApp.toMode(settings.lead_whatsapp_mode);
  const cfg = {
    accountSid: String(settings.twilio_account_sid || '').trim(),
    authToken: String(settings.twilio_auth_token || '').trim(),
    from: String(settings.twilio_whatsapp_from || '').trim(),
  };
  return { mode, cfg: cfg.accountSid && cfg.authToken && cfg.from ? cfg : null };
};

class LeadController {
  async getAll(req, res, next) {
    try {
      const filters = {
        status: req.query.status,
        campaignId: req.query.campaignId,
        waSent: req.query.waSent,
        search: req.query.search,
        limit: req.query.limit,
        page: req.query.page
      };
      const leads = await Lead.getAll(filters);
      res.json({ success: true, data: leads });
    } catch (error) {
      next(error);
    }
  }

  async getById(req, res, next) {
    try {
      const lead = await Lead.getById(req.params.id);
      if (!lead) {
        return res.status(404).json({ success: false, message: 'Lead not found' });
      }
      res.json({ success: true, data: lead });
    } catch (error) {
      next(error);
    }
  }

  async create(req, res, next) {
    try {
      if (invalidStatus(req.body.status)) return rejectStatus(res);
      if (req.body.status === 'Converted') {
        return res.status(400).json({ success: false, message: USE_CONVERT });
      }
      const id = await Lead.create({ ...req.body, createdBy: req.user?.id });
      const lead = await Lead.getById(id);
      res.status(201).json({ success: true, message: 'Lead created', data: lead });
    } catch (error) {
      next(error);
    }
  }

  async update(req, res, next) {
    try {
      if (invalidStatus(req.body.status)) return rejectStatus(res);
      const { status } = req.body;
      if (status !== undefined && status !== null) {
        const current = await Lead.getById(req.params.id);
        if (!current) {
          return res.status(404).json({ success: false, message: 'Lead not found' });
        }
        if (current.customerId && status !== 'Converted') {
          return res.status(400).json({ success: false, message: STATUS_LOCKED });
        }
        // Re-saving an unchanged status is fine (the edit form sends every field).
        if (!current.customerId && status === 'Converted' && current.status !== 'Converted') {
          return res.status(400).json({ success: false, message: USE_CONVERT });
        }
      }
      const success = await Lead.update(req.params.id, req.body);
      if (!success) {
        return res.status(404).json({ success: false, message: 'Lead not found' });
      }
      const lead = await Lead.getById(req.params.id);
      res.json({ success: true, message: 'Lead updated', data: lead });
    } catch (error) {
      next(error);
    }
  }

  async delete(req, res, next) {
    try {
      const success = await Lead.delete(req.params.id);
      if (!success) {
        return res.status(404).json({ success: false, message: 'Lead not found' });
      }
      res.json({ success: true, message: 'Lead deleted' });
    } catch (error) {
      next(error);
    }
  }

  async deleteMany(req, res, next) {
    try {
      const { ids } = req.body;
      const count = await Lead.deleteMany(ids);
      res.json({ success: true, message: `${count} leads deleted` });
    } catch (error) {
      next(error);
    }
  }

  async bulkCreate(req, res, next) {
    try {
      const { leads } = req.body;
      const result = await Lead.bulkCreate(leads);
      res.json({ success: true, message: `${result.imported} leads imported, ${result.skipped} skipped`, ...result });
    } catch (error) {
      next(error);
    }
  }

  async markSent(req, res, next) {
    try {
      const { ids } = req.body;
      const count = await Lead.markSent(ids);
      res.json({ success: true, message: `${count} leads marked as sent` });
    } catch (error) {
      next(error);
    }
  }

  async clearAll(req, res, next) {
    try {
      const count = await Lead.clearAll();
      res.json({ success: true, message: `${count} leads deleted` });
    } catch (error) {
      next(error);
    }
  }

  async convert(req, res, next) {
    try {
      const { name, type, area, contactNumber, address } = req.body;
      const result = await Lead.convertToCustomer(req.params.id, {
        name, type, area, contactNumber, address, createdBy: req.user?.id,
      });
      res.json({
        success: true,
        message: result.created
          ? `Customer ${result.customer.customerId} created`
          : `Linked to existing customer ${result.customer.customerId}`,
        data: result,
      });
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      next(error);
    }
  }
}

class LeadCampaignController {
  async getAll(req, res, next) {
    try {
      const campaigns = await LeadCampaign.getAll();
      res.json({ success: true, data: campaigns });
    } catch (error) {
      next(error);
    }
  }

  async create(req, res, next) {
    try {
      const id = await LeadCampaign.create(req.body);
      const campaign = await LeadCampaign.getById(id);
      res.status(201).json({ success: true, message: 'Campaign created', data: campaign });
    } catch (error) {
      next(error);
    }
  }

  async markSent(req, res, next) {
    try {
      const { contactId } = req.body;
      const campaign = await LeadCampaign.markSent(req.params.id, contactId);
      if (!campaign) {
        return res.status(404).json({ success: false, message: 'Campaign not found' });
      }
      res.json({ success: true, data: campaign });
    } catch (error) {
      next(error);
    }
  }

  async delete(req, res, next) {
    try {
      const success = await LeadCampaign.delete(req.params.id);
      if (!success) {
        return res.status(404).json({ success: false, message: 'Campaign not found' });
      }
      res.json({ success: true, message: 'Campaign deleted' });
    } catch (error) {
      next(error);
    }
  }

  // Admin only (route). Checks run in the spec's order and the first failure wins; nothing is written on any error.
  async twilioSend(req, res, next) {
    try {
      const campaign = await LeadCampaign.getById(req.params.id);
      if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found' });
      const template = await LeadTemplate.getById(req.body.templateId);
      if (!template) return res.status(404).json({ success: false, message: 'Template not found' });
      const { mode, cfg } = await whatsAppSetup();
      // The page says which mode it showed, so "Send test" can never turn into a real send.
      if (req.body.mode !== undefined && req.body.mode !== mode) {
        return res.status(409).json({ success: false, message: MODE_CHANGED });
      }
      if (mode === 'live' && !template.twilioContentSid) {
        return res.status(400).json({ success: false, message: 'This template has no Twilio Content SID' });
      }
      if (mode === 'live' && template.twilioStatus !== 'approved') {
        return res.status(400).json({ success: false, message: NOT_APPROVED });
      }
      const checked = LeadWhatsApp.validateVariables(template.content, req.body.variables);
      if (checked.error) return res.status(400).json({ success: false, message: checked.error });
      if (mode === 'live' && !cfg) return res.status(400).json({ success: false, message: 'Twilio is not configured' });
      // Check and reserve the run slot with no await in between.
      if (!LeadWhatsApp.reserveSlot(campaign.id, mode)) {
        return res.status(409).json({ success: false, message: 'A WhatsApp send is already running' });
      }
      const summary = await LeadWhatsApp.startSend({
        campaign, template, variables: checked.variables, cfg, mode, userId: req.user?.id,
      });
      res.status(202).json({ success: true, data: summary });
    } catch (error) {
      next(error);
    }
  }

  async twilioRetry(req, res, next) {
    try {
      const campaign = await LeadCampaign.getById(req.params.id);
      if (!campaign) return res.status(404).json({ success: false, message: 'Campaign not found' });
      const { mode, cfg } = await whatsAppSetup();
      if (req.body.mode !== undefined && req.body.mode !== mode) {
        return res.status(409).json({ success: false, message: MODE_CHANGED });
      }
      if (mode === 'live' && !cfg) return res.status(400).json({ success: false, message: 'Twilio is not configured' });
      if (!LeadWhatsApp.reserveSlot(campaign.id, mode)) {
        return res.status(409).json({ success: false, message: 'A WhatsApp send is already running' });
      }
      const summary = await LeadWhatsApp.startRetry({ campaign, cfg, mode, userId: req.user?.id });
      res.status(202).json({ success: true, data: summary });
    } catch (error) {
      next(error);
    }
  }

  async twilioMessages(req, res, next) {
    try {
      const { mode } = await whatsAppSetup();
      const progress = await LeadWhatsApp.getProgress(req.params.id, mode);
      res.json({ success: true, data: progress });
    } catch (error) {
      next(error);
    }
  }

  // Admin only (route). Removes every test-mode result; real messages are never touched.
  async clearTwilioTestData(req, res, next) {
    try {
      if (!(await LeadWhatsApp.clearTestData())) {
        return res.status(409).json({ success: false, message: 'A WhatsApp send is already running' });
      }
      res.json({ success: true, message: 'Test results cleared' });
    } catch (error) {
      next(error);
    }
  }
}

class LeadTemplateController {
  // Admin only (route). Only reads from Twilio, so it works in test mode too.
  async twilioSync(req, res, next) {
    try {
      const settings = await AutomationSettings.getAll();
      const cfg = {
        accountSid: String(settings.twilio_account_sid || '').trim(),
        authToken: String(settings.twilio_auth_token || '').trim(),
      };
      if (!cfg.accountSid || !cfg.authToken) {
        return res.status(400).json({ success: false, message: 'Save the Twilio Account SID and Auth Token in Automation Center first' });
      }
      let result;
      try {
        result = await syncTemplates(cfg, req.user?.id);
      } catch (error) {
        if (error.sqlState) throw error; // our database, not Twilio
        logger.error(`Template sync failed: ${error.code || ''} ${error.message}`);
        // 502, not Twilio's own 401: the browser logs the user out on a 401.
        return res.status(502).json({
          success: false,
          message: error.httpStatus === 401
            ? 'Twilio refused the Account SID or Auth Token. Check them in Automation Center.'
            : 'Could not load templates from Twilio. Nothing was changed; try again in a minute.',
        });
      }
      res.json({ success: true, message: 'Templates synced', data: result });
    } catch (error) {
      next(error);
    }
  }

  async getAll(req, res, next) {
    try {
      const templates = await LeadTemplate.getAll();
      res.json({ success: true, data: templates });
    } catch (error) {
      next(error);
    }
  }

  async create(req, res, next) {
    try {
      const sid = readContentSid(req.body.twilioContentSid);
      if (sid.error) return res.status(400).json({ success: false, message: sid.error });
      const id = await LeadTemplate.create({ ...req.body, twilioContentSid: sid.value });
      res.status(201).json({ success: true, message: 'Template created', id });
    } catch (error) {
      next(error);
    }
  }

  async update(req, res, next) {
    try {
      const { name } = req.body;
      if (name !== undefined && String(name || '').trim() === '') {
        return res.status(400).json({ success: false, message: 'Template name is required' });
      }
      const sid = readContentSid(req.body.twilioContentSid);
      if (sid.error) return res.status(400).json({ success: false, message: sid.error });
      const template = await LeadTemplate.update(req.params.id, {
        name, content: req.body.content, message: req.body.message, twilioContentSid: sid.value,
      });
      if (!template) return res.status(404).json({ success: false, message: 'Template not found' });
      res.json({ success: true, message: 'Template updated', data: template });
    } catch (error) {
      next(error);
    }
  }

  async delete(req, res, next) {
    try {
      const success = await LeadTemplate.delete(req.params.id);
      if (!success) {
        return res.status(404).json({ success: false, message: 'Template not found' });
      }
      res.json({ success: true, message: 'Template deleted' });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { LeadController: new LeadController(), LeadCampaignController: new LeadCampaignController(), LeadTemplateController: new LeadTemplateController() };
