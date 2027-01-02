const { promisePool } = require('../config/database');

// Incoming WhatsApp messages and opt-outs (migration 018). Phones are always "+<country code><number>".

const STOP_WORDS = ['STOP', 'UNSUBSCRIBE'];
const START_WORDS = ['START'];

// Only a message that is just the word counts, so "don't stop" is an ordinary message.
const keywordOf = (body) => {
  const word = String(body || '').trim().replace(/[.!\s]+$/, '').toUpperCase();
  if (STOP_WORDS.includes(word)) return 'stop';
  if (START_WORDS.includes(word)) return 'start';
  return null;
};

class WhatsAppInbox {
  /**
   * Saves one incoming message and updates its contact and leads, all or nothing.
   * Returns { duplicate, isOwner, keyword: 'stop' | 'start' | null }.
   */
  static async saveInbound({ phone, name, body, mediaUrl, sid, ownerPhone }) {
    const keyword = keywordOf(body);
    const isOwner = phone === ownerPhone;
    const conn = await promisePool.getConnection();
    try {
      await conn.beginTransaction();

      // First, because it locks this phone's row: two messages at the same time are handled one after the other.
      await conn.query(
        `INSERT INTO whatsapp_contacts (phone, name, lastInboundAt) VALUES (?, ?, NOW())
         ON DUPLICATE KEY UPDATE name = COALESCE(VALUES(name), name), lastInboundAt = NOW()`,
        [phone, name || null]
      );
      await conn.query(
        `INSERT INTO whatsapp_messages (phone, direction, body, mediaUrl, twilioSid) VALUES (?, 'inbound', ?, ?, ?)`,
        [phone, body, mediaUrl || null, sid]
      );

      if (keyword === 'stop') {
        await conn.query('UPDATE whatsapp_contacts SET optedOut = 1, optedOutAt = NOW() WHERE phone = ?', [phone]);
      } else if (keyword === 'start') {
        await conn.query('UPDATE whatsapp_contacts SET optedOut = 0, optedOutAt = NULL WHERE phone = ?', [phone]);
      } else if (!isOwner) {
        await WhatsAppInbox._updateLeads(conn, phone, name);
      }

      await conn.commit();
      return { duplicate: false, isOwner, keyword };
    } catch (error) {
      await conn.rollback();
      // Twilio sent the same message again: it is already saved.
      if (error.code === 'ER_DUP_ENTRY') return { duplicate: true, isOwner, keyword };
      throw error;
    } finally {
      conn.release();
    }
  }

  // Marks the sender's leads as Replied, or adds a lead when we don't know the number at all.
  static async _updateLeads(conn, phone, name) {
    const digits = phone.slice(1);
    // Indian numbers are often typed without 91, so compare their last 10 digits.
    const local = /^91\d{10}$/.test(digits) ? digits.slice(2) : digits;

    // Leads typed in by hand may have no normalizedPhone.
    const [leads] = await conn.query(
      `SELECT id FROM leads WHERE normalizedPhone = ?
         OR (COALESCE(normalizedPhone, '') = '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', ''), ?) = ?)`,
      [digits, local.length, local]
    );
    if (leads.length > 0) {
      await conn.query(
        `UPDATE leads SET status = 'Replied', updatedAt = NOW() WHERE id IN (?) AND status IN ('New', 'Contacted')`,
        [leads.map((l) => l.id)]
      );
      return;
    }

    const [customers] = await conn.query(
      'SELECT id FROM customers WHERE contactNumber = ? AND COALESCE(isDeleted, 0) = 0 LIMIT 1', [local]
    );
    if (customers.length > 0) return;

    await conn.query(
      `INSERT INTO leads (name, phone, normalizedPhone, status, source, waSent, createdBy) VALUES (?, ?, ?, 'Replied', 'WhatsApp', 0, 1)`,
      [name || 'Unknown', phone, digits]
    );
  }

  // Which of these phones replied STOP. Returns a Set.
  static async getOptedOut(phones) {
    if (phones.length === 0) return new Set();
    const [rows] = await promisePool.query('SELECT phone FROM whatsapp_contacts WHERE optedOut = 1 AND phone IN (?)', [phones]);
    return new Set(rows.map((r) => r.phone));
  }
}

module.exports = WhatsAppInbox;
