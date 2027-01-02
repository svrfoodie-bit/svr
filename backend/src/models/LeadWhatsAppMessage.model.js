const { promisePool } = require('../config/database');
const { LeadCampaign } = require('./LeadCampaign.model');

// Per-message log for Twilio WhatsApp sends (spec 0001). `lead_whatsapp_attempts` holds one row per
// Twilio call so the 24 h limit counts every attempt, even ones Retry later overwrites.

const STATUSES = ['queued', 'sending', 'accepted', 'sent', 'failed', 'skipped', 'deferred'];

// A send whose outcome we can't know (the message may have gone out). Never resent.
const UNKNOWN_CODES = ['UNKNOWN_OUTCOME', 'TIMEOUT', 'NETWORK_AFTER_DISPATCH'];
// HTTP_5xx: Twilio may have sent it. HTTP_2xx: Twilio said yes but the body was unreadable.
const isUnknownCode = (code) => UNKNOWN_CODES.includes(code) || /^HTTP_[25]\d\d$/.test(code || '');

const UNKNOWN_LIST_SQL = UNKNOWN_CODES.map((c) => `'${c}'`).join(', ');
const HTTP_UNKNOWN_SQL = `'^HTTP_[25][0-9][0-9]$'`;
// SQL twin of isUnknownCode() for a nullable column.
const isUnknownSql = (col = 'errorCode') =>
  `(${col} IN (${UNKNOWN_LIST_SQL}) OR ${col} REGEXP ${HTTP_UNKNOWN_SQL})`;
const notUnknownSql = (col = 'errorCode') =>
  `(COALESCE(${col}, '') NOT IN (${UNKNOWN_LIST_SQL}) AND COALESCE(${col}, '') NOT REGEXP ${HTTP_UNKNOWN_SQL})`;

// Upsert guard: only failed / deferred / skipped rows without an unknown-outcome code are rewritten.
// deferred and skipped rows normally have a NULL errorCode, hence COALESCE.
const REEVALUATE_GUARD = `status IN ('failed', 'deferred', 'skipped') AND ${notUnknownSql()}`;

const trunc = (value, max) => (value === null || value === undefined ? null : String(value).slice(0, max));
const placeholders = (list) => list.map(() => '?').join(', ');

class LeadWhatsAppMessage {
  static get messagesTable() { return 'lead_whatsapp_messages'; }
  static get attemptsTable() { return 'lead_whatsapp_attempts'; }
  static get updatesLeads() { return true; }
  // Only the exact value 'live' gives the live tables, so a mistake can never touch them.
  static forMode(mode) { return mode === 'live' ? LeadWhatsAppMessage : LeadWhatsAppTestMessage; }

  static get STATUSES() { return STATUSES; }
  static get UNKNOWN_CODES() { return UNKNOWN_CODES; }
  static isUnknownCode(code) { return isUnknownCode(code); }

  // ---- run start ----------------------------------------------------------------------------

  // (a) never attempted, so safe to retry
  static async sweepQueued() {
    const [r] = await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'deferred', errorCode = NULL, errorMessage = ? WHERE status = 'queued'`,
      ['Interrupted before send']
    );
    return r.affectedRows;
  }

  // (b) the call may have gone out: unknown outcome
  static async sweepSending() {
    const [r] = await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'failed', errorCode = 'UNKNOWN_OUTCOME', errorMessage = ? WHERE status = 'sending'`,
      ['Interrupted — check the Twilio console']
    );
    return r.affectedRows;
  }

  // (c) accepted by Twilio earlier; their final status still has to be checked
  static async getOldAccepted() {
    const [rows] = await promisePool.query(
      `SELECT id, campaignId, leadId, twilioSid, twilioStatus FROM ${this.messagesTable}
       WHERE status = 'accepted' AND twilioSid IS NOT NULL ORDER BY id`
    );
    return rows;
  }

  // ---- enqueue ------------------------------------------------------------------------------

  static async getLeadsByIds(ids) {
    if (!ids.length) return [];
    const [rows] = await promisePool.query(
      `SELECT id, name, phone, normalizedPhone FROM leads WHERE id IN (${placeholders(ids)})`,
      ids
    );
    return rows;
  }

  // This campaign's existing rows for these leads and SIDs (rule 2: the lead's own row decides first).
  static async getOwnRows(campaignId, leadIds, contentSids) {
    if (!leadIds.length || !contentSids.length) return [];
    const [rows] = await promisePool.query(
      `SELECT id, leadId, contentSid, status, errorCode FROM ${this.messagesTable}
       WHERE campaignId = ? AND leadId IN (${placeholders(leadIds)}) AND contentSid IN (${placeholders(contentSids)})`,
      [campaignId, ...leadIds, ...contentSids]
    );
    return rows;
  }

  // Rule 5: numbers already reached (or possibly reached) with this SID, in ANY campaign.
  // Returns a Set of `${toNumber}|${contentSid}`.
  static async getBlockedKeys(numbers, contentSids) {
    if (!numbers.length || !contentSids.length) return new Set();
    const [rows] = await promisePool.query(
      `SELECT DISTINCT toNumber, contentSid FROM ${this.messagesTable}
       WHERE toNumber IN (${placeholders(numbers)}) AND contentSid IN (${placeholders(contentSids)})
         AND (status IN ('accepted', 'sent') OR (status = 'failed' AND ${isUnknownSql()}))`,
      [...numbers, ...contentSids]
    );
    return new Set(rows.map((r) => `${r.toNumber}|${r.contentSid}`));
  }

  // Rule 6: every attempt in the rolling 24 h, including ones that later failed and retries.
  static async getUsedLast24h() {
    const [rows] = await promisePool.query(
      `SELECT COUNT(*) AS used FROM ${this.attemptsTable} WHERE attemptedAt >= NOW() - INTERVAL 24 HOUR`
    );
    return Number(rows[0].used) || 0;
  }

  // Rule 7: one multi-row upsert. VALUES() works on MariaDB and MySQL 8 (the `AS new` alias does not
  // exist on MariaDB). Both engines apply assignments left to right and later ones see new values, so
  // errorCode and then status are assigned LAST; every other column is evaluated against the old row.
  static async upsertMany(rows) {
    if (!rows.length) return 0;
    const values = rows.map((r) => [
      r.leadId, r.campaignId, r.templateId ?? null, r.contentSid, r.contentVariables ?? null,
      r.toNumber ?? null, r.status, trunc(r.errorMessage, 500), r.createdBy ?? null,
    ]);
    const take = (col) => `${col} = IF(${REEVALUATE_GUARD}, VALUES(${col}), ${col})`;
    const clear = (col) => `${col} = IF(${REEVALUATE_GUARD}, NULL, ${col})`;
    const assignments = [
      take('templateId'), take('contentVariables'), take('toNumber'), take('createdBy'), take('errorMessage'),
      clear('twilioStatus'), clear('twilioSid'), clear('sentAt'),
      clear('errorCode'),
      take('status'),
    ].join(',\n         ');
    const [r] = await promisePool.query(
      `INSERT INTO ${this.messagesTable}
         (leadId, campaignId, templateId, contentSid, contentVariables, toNumber, status, errorMessage, createdBy)
       VALUES ?
       ON DUPLICATE KEY UPDATE
         ${assignments}`,
      [values]
    );
    return r.affectedRows;
  }

  // Rows this enqueue queued (run start already deferred every older queued row), oldest first.
  static async getQueued(campaignId) {
    const [rows] = await promisePool.query(
      `SELECT * FROM ${this.messagesTable} WHERE campaignId = ? AND status = 'queued' ORDER BY id`,
      [campaignId]
    );
    return rows;
  }

  // Retry candidates: deferred rows and failed rows that are not unknown outcomes.
  static async getRetryable(campaignId) {
    const [rows] = await promisePool.query(
      `SELECT * FROM ${this.messagesTable}
       WHERE campaignId = ? AND (status = 'deferred' OR (status = 'failed' AND ${notUnknownSql()}))
       ORDER BY leadId`,
      [campaignId]
    );
    return rows;
  }

  // ---- send loop ----------------------------------------------------------------------------

  // Before the Twilio call: row -> sending and one attempt row, in ONE transaction.
  // Returns false when the row is no longer queued (nothing is written).
  static async markSending(id) {
    const conn = await promisePool.getConnection();
    try {
      await conn.beginTransaction();
      const [r] = await conn.query(
        `UPDATE ${this.messagesTable} SET status = 'sending' WHERE id = ? AND status = 'queued'`, [id]
      );
      if (r.affectedRows === 0) {
        await conn.rollback();
        return false;
      }
      await conn.query(`INSERT INTO ${this.attemptsTable} (messageId) VALUES (?)`, [id]);
      await conn.commit();
      return true;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  static async markAccepted(id, sid, twilioStatus) {
    await promisePool.query(
      `UPDATE ${this.messagesTable}
       SET status = 'accepted', twilioSid = ?, twilioStatus = ?, sentAt = NOW(), errorCode = NULL, errorMessage = NULL
       WHERE id = ?`,
      [sid || null, trunc(twilioStatus, 20), id]
    );
  }

  static async markFailed(id, code, message, twilioStatus = null) {
    await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'failed', errorCode = ?, errorMessage = ?, twilioStatus = COALESCE(?, twilioStatus)
       WHERE id = ?`,
      [trunc(code, 30), trunc(message, 500), trunc(twilioStatus, 20), id]
    );
  }

  static async markDeferred(id, message) {
    await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'deferred', errorCode = NULL, errorMessage = ? WHERE id = ?`,
      [trunc(message, 500), id]
    );
  }

  static async markSkipped(id, message) {
    await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'skipped', errorCode = NULL, errorMessage = ? WHERE id = ?`,
      [trunc(message, 500), id]
    );
  }

  // The rest of a campaign's still-queued rows (limit reached, 429, 401, campaign deleted).
  static async deferQueued(campaignId, message) {
    const [r] = await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'deferred', errorCode = NULL, errorMessage = ?
       WHERE campaignId = ? AND status = 'queued'`,
      [trunc(message, 500), campaignId]
    );
    return r.affectedRows;
  }

  static async skipQueued(campaignId, message) {
    const [r] = await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'skipped', errorCode = NULL, errorMessage = ?
       WHERE campaignId = ? AND status = 'queued'`,
      [trunc(message, 500), campaignId]
    );
    return r.affectedRows;
  }

  static async failQueued(campaignId, code, message) {
    const [r] = await promisePool.query(
      `UPDATE ${this.messagesTable} SET status = 'failed', errorCode = ?, errorMessage = ?
       WHERE campaignId = ? AND status = 'queued'`,
      [trunc(code, 30), trunc(message, 500), campaignId]
    );
    return r.affectedRows;
  }

  // ---- status check -------------------------------------------------------------------------

  static async setTwilioStatus(id, twilioStatus) {
    await promisePool.query(`UPDATE ${this.messagesTable} SET twilioStatus = ? WHERE id = ?`, [trunc(twilioStatus, 20), id]);
  }

  // Confirmed (or unconfirmed-after-timeout) sent: row, lead and campaign in ONE transaction.
  // A deleted lead or campaign just updates 0 rows; the row is still committed as sent.
  // Returns false when the row was no longer `accepted`.
  static async confirmSent(row, twilioStatus) {
    const conn = await promisePool.getConnection();
    try {
      await conn.beginTransaction();
      const [r] = await conn.query(
        `UPDATE ${this.messagesTable} SET status = 'sent', twilioStatus = COALESCE(?, twilioStatus), errorCode = NULL, errorMessage = NULL
         WHERE id = ? AND status = 'accepted'`,
        [trunc(twilioStatus, 20), row.id]
      );
      if (r.affectedRows === 0) {
        await conn.rollback();
        return false;
      }
      if (this.updatesLeads) {
        await conn.query('UPDATE leads SET waSent = 1 WHERE id = ?', [row.leadId]);
        await conn.query(`UPDATE leads SET status = 'Contacted' WHERE id = ? AND status = 'New'`, [row.leadId]);
        await LeadCampaign.addSentIdLocked(conn, row.campaignId, row.leadId);
      }
      await conn.commit();
      return true;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  // ---- progress -----------------------------------------------------------------------------

  // At most 1000 rows. Failed and deferred rows come first (retryable failures before unknown outcomes),
  // so a large campaign never hides its problems behind sent rows.
  static async getProgress(campaignId) {
    const [countRows] = await promisePool.query(
      `SELECT status, COUNT(*) AS n FROM ${this.messagesTable} WHERE campaignId = ? GROUP BY status`,
      [campaignId]
    );
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const row of countRows) counts[row.status] = Number(row.n);

    const [messages] = await promisePool.query(
      `SELECT m.id, m.leadId, l.name AS leadName, m.toNumber, m.status, m.twilioStatus, m.errorCode,
              m.errorMessage, m.twilioSid, m.sentAt, m.createdAt
       FROM ${this.messagesTable} m LEFT JOIN leads l ON l.id = m.leadId
       WHERE m.campaignId = ?
       ORDER BY CASE
         WHEN m.status = 'failed' AND ${notUnknownSql('m.errorCode')} THEN 0
         WHEN m.status = 'failed' THEN 1
         WHEN m.status = 'deferred' THEN 2
         ELSE 3 END, m.id DESC LIMIT 1000`,
      [campaignId]
    );
    return { counts, messages: messages.map((m) => ({ ...m, leadName: m.leadName ?? null })) };
  }
}

// Test mode (spec 0002): the same queries on separate tables; leads and campaigns are never changed.
class LeadWhatsAppTestMessage extends LeadWhatsAppMessage {
  static get messagesTable() { return 'lead_whatsapp_test_messages'; }
  static get attemptsTable() { return 'lead_whatsapp_test_attempts'; }
  static get updatesLeads() { return false; }

  // Exists only here: live history can't be cleared.
  static async clearAll() {
    await promisePool.query(`DELETE FROM ${this.messagesTable}`);
    await promisePool.query(`DELETE FROM ${this.attemptsTable}`);
  }
}

module.exports = LeadWhatsAppMessage;
