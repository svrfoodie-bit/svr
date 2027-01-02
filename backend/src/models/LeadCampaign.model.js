const { promisePool } = require('../config/database');

// contactIds / sentIds come back as a string on MariaDB (JSON = LONGTEXT) and on
// TEXT columns, but already parsed on MySQL 8 JSON columns. Accept both, and
// store ids as numbers so includes() comparisons are reliable.
const parseIds = (value) => {
  let list = value;
  if (typeof value === 'string') {
    try { list = JSON.parse(value); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(Number).filter(Number.isFinite))];
};

const toCampaign = (r) => ({ ...r, contactIds: parseIds(r.contactIds), sentIds: parseIds(r.sentIds) });

class LeadCampaign {
  static async create(data) {
    const query = `
      INSERT INTO lead_campaigns (name, description, template, contactIds, sentIds, createdBy)
      VALUES (?, ?, ?, ?, ?, ?)
    `;
    const [result] = await promisePool.query(query, [
      data.name,
      data.description || null,
      data.template || null,
      JSON.stringify(parseIds(data.contactIds || [])),
      JSON.stringify([]),
      data.createdBy || 1
    ]);
    return result.insertId;
  }

  static async getAll() {
    const [rows] = await promisePool.query('SELECT * FROM lead_campaigns ORDER BY createdAt DESC');
    return rows.map(toCampaign);
  }

  static async getById(id) {
    const [rows] = await promisePool.query('SELECT * FROM lead_campaigns WHERE id = ?', [id]);
    return rows[0] ? toCampaign(rows[0]) : null;
  }

  // Adds a lead id to sentIds with a row lock, on the caller's connection and transaction.
  // Click-to-chat and the Twilio confirm both go through here so they can't overwrite each
  // other's ids. Returns false when the campaign does not exist.
  static async addSentIdLocked(conn, campaignId, contactId) {
    const [rows] = await conn.query('SELECT sentIds FROM lead_campaigns WHERE id = ? FOR UPDATE', [campaignId]);
    if (!rows[0]) return false;
    const id = Number(contactId);
    const sentIds = parseIds(rows[0].sentIds);
    if (Number.isFinite(id) && !sentIds.includes(id)) sentIds.push(id);
    await conn.query('UPDATE lead_campaigns SET sentIds = ? WHERE id = ?', [JSON.stringify(sentIds), campaignId]);
    return true;
  }

  // Returns null when the campaign does not exist.
  static async markSent(campaignId, contactId) {
    const conn = await promisePool.getConnection();
    let found;
    try {
      await conn.beginTransaction();
      found = await LeadCampaign.addSentIdLocked(conn, campaignId, contactId);
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
    return found ? LeadCampaign.getById(campaignId) : null;
  }

  static async delete(id) {
    const [result] = await promisePool.query('DELETE FROM lead_campaigns WHERE id = ?', [id]);
    return result.affectedRows > 0;
  }
}

class LeadTemplate {
  static async create(data) {
    const query = `INSERT INTO lead_templates (name, content, twilioContentSid, createdBy) VALUES (?, ?, ?, ?)`;
    const [result] = await promisePool.query(query, [
      data.name,
      data.content || data.message || '',
      data.twilioContentSid || null,
      data.createdBy || 1
    ]);
    return result.insertId;
  }

  // Same `message` alias as getAll; null when the template does not exist.
  static async getById(id) {
    const [rows] = await promisePool.query('SELECT * FROM lead_templates WHERE id = ?', [id]);
    return rows[0] ? { ...rows[0], message: rows[0].content || '' } : null;
  }

  // Whitelisted partial update; `message` is accepted as an alias of `content`.
  // Returns the updated template, or null when it does not exist.
  static async update(id, data) {
    const sets = [];
    const params = [];
    if (data.name !== undefined) { sets.push('name = ?'); params.push(data.name); }
    const content = data.content !== undefined ? data.content : data.message;
    if (content !== undefined) { sets.push('content = ?'); params.push(content); }
    if (data.twilioContentSid !== undefined) {
      // Another Content SID is another template, so its approval is unknown. This must come before the SID is set.
      sets.push('twilioStatus = IF(twilioContentSid <=> ?, twilioStatus, NULL)'); params.push(data.twilioContentSid || null);
      sets.push('twilioContentSid = ?'); params.push(data.twilioContentSid || null);
    }
    if (sets.length > 0) {
      await promisePool.query(`UPDATE lead_templates SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    }
    return LeadTemplate.getById(id);
  }

  static async getAll() {
    const [rows] = await promisePool.query('SELECT * FROM lead_templates ORDER BY createdAt DESC');
    // The UI reads `message`; the column is `content`.
    return rows.map((r) => ({ ...r, message: r.content || '' }));
  }

  // Saves a full template list from Twilio: { sid, name, content, status, supported }[].
  // Known templates (same Content SID) keep their local name. All or nothing.
  static async saveSynced(items, userId) {
    const counts = { added: 0, updated: 0, removed: 0 };
    const conn = await promisePool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT id, twilioContentSid, twilioStatus FROM lead_templates WHERE twilioContentSid IS NOT NULL FOR UPDATE');
      const bySid = new Map(items.map((t) => [t.sid.toLowerCase(), t]));
      const known = new Set();
      for (const row of rows) {
        const sid = row.twilioContentSid.toLowerCase();
        const item = bySid.get(sid);
        known.add(sid);
        if (!item) {
          if (row.twilioStatus !== 'deleted') counts.removed += 1;
          await conn.query("UPDATE lead_templates SET twilioStatus = 'deleted' WHERE id = ?", [row.id]);
        } else if (!item.supported) {
          await conn.query("UPDATE lead_templates SET twilioStatus = 'unsupported' WHERE id = ?", [row.id]);
        } else {
          counts.updated += 1;
          await conn.query('UPDATE lead_templates SET content = ?, twilioStatus = ? WHERE id = ?', [item.content, item.status, row.id]);
        }
      }
      for (const [sid, item] of bySid) {
        if (known.has(sid) || !item.supported) continue;
        counts.added += 1;
        await conn.query(
          'INSERT INTO lead_templates (name, content, twilioContentSid, twilioStatus, createdBy) VALUES (?, ?, ?, ?, ?)',
          [item.name, item.content, item.sid, item.status, userId || 1]
        );
      }
      await conn.commit();
      return counts;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  static async delete(id) {
    const [result] = await promisePool.query('DELETE FROM lead_templates WHERE id = ?', [id]);
    return result.affectedRows > 0;
  }
}

module.exports = { LeadCampaign, LeadTemplate };
