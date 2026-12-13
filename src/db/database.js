import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CUSTOMERS, DEFAULT_TEMPLATE } from "../data/defaultCustomers.js";
import { normalizePhoneNumber } from "../utils/phone.js";

export class AutomationDatabase {
  constructor(dbPath, defaultCountryCode = "91") {
    this.dbPath = dbPath;
    this.defaultCountryCode = defaultCountryCode;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#migrate();
    this.#seedDefaults();
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already closed
      }
      throw error;
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        external_id INTEGER UNIQUE,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        normalized_phone TEXT,
        jid TEXT,
        phone_valid INTEGER NOT NULL DEFAULT 1,
        phone_error TEXT,
        remark TEXT DEFAULT 'N/A',
        is_custom INTEGER NOT NULL DEFAULT 0,
        opted_out INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        last_sent_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_customers_normalized_phone
        ON customers(normalized_phone);

      CREATE TABLE IF NOT EXISTS campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        template TEXT NOT NULL,
        poster_path TEXT,
        poster_mime TEXT,
        status TEXT NOT NULL,
        total_count INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        min_delay_ms INTEGER NOT NULL DEFAULT 4000,
        max_delay_ms INTEGER NOT NULL DEFAULT 9000,
        created_at TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS campaign_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        customer_id INTEGER NOT NULL,
        customer_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        jid TEXT,
        message_text TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        wa_message_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_campaign_jobs_campaign_status
        ON campaign_jobs(campaign_id, status, id);
    `);
  }

  #seedDefaults() {
    const now = new Date().toISOString();
    const existingCount = this.db.prepare("SELECT COUNT(*) AS count FROM customers").get().count;

    if (existingCount === 0) {
      const insertCustomer = this.db.prepare(`
        INSERT INTO customers (
          external_id, name, phone, normalized_phone, jid, phone_valid, phone_error,
          remark, is_custom, opted_out, sent_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
      `);

      this.transaction(() => {
        for (const c of DEFAULT_CUSTOMERS) {
          const norm = normalizePhoneNumber(c.phone, this.defaultCountryCode);
          insertCustomer.run(
            c.id,
            c.name,
            c.phone,
            norm.digits || null,
            norm.jid || null,
            norm.valid ? 1 : 0,
            norm.reason || null,
            c.remark || "N/A",
            now
          );
        }
      });
    }

    const templateRow = this.getSetting("template");
    if (templateRow === null) {
      this.setSetting("template", DEFAULT_TEMPLATE);
    }
  }

  getSetting(key) {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row ? row.value : null;
  }

  setSetting(key, value) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, String(value), now);
  }

  deleteSetting(key) {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  getAllSettings() {
    const rows = this.db.prepare("SELECT key, value FROM settings").all();
    const out = {};
    for (const row of rows) {
      out[row.key] = row.value;
    }
    return {
      template: out.template ?? DEFAULT_TEMPLATE,
      senderPhone: out.sender_phone ?? "",
      posterPath: out.poster_path ?? null,
      posterName: out.poster_name ?? null,
      posterMime: out.poster_mime ?? null
    };
  }

  listCustomers({ filter = "all", search = "" } = {}) {
    const clauses = [];
    const params = [];

    if (filter === "pending") {
      clauses.push("sent_count = 0");
    } else if (filter === "sent") {
      clauses.push("sent_count > 0");
    } else if (filter === "invalid") {
      clauses.push("phone_valid = 0");
    } else if (filter === "opted_out") {
      clauses.push("opted_out = 1");
    }

    const q = String(search || "").trim().toLowerCase();
    if (q) {
      clauses.push(`(
        LOWER(name) LIKE ? OR
        phone LIKE ? OR
        COALESCE(normalized_phone, '') LIKE ? OR
        LOWER(COALESCE(remark, '')) LIKE ? OR
        CAST(COALESCE(external_id, id) AS TEXT) = ?
      )`);
      const like = `%${q}%`;
      params.push(like, like, like, like, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`
      SELECT
        id, external_id, name, phone, normalized_phone, jid,
        phone_valid, phone_error, remark, is_custom, opted_out,
        sent_count, last_sent_at, created_at
      FROM customers
      ${where}
      ORDER BY COALESCE(external_id, id + 100000) ASC, id ASC
    `).all(...params);

    const summary = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN sent_count > 0 THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN sent_count = 0 THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN phone_valid = 0 THEN 1 ELSE 0 END) AS invalid,
        SUM(CASE WHEN opted_out = 1 THEN 1 ELSE 0 END) AS optedOut
      FROM customers
    `).get();

    return { customers: rows, summary };
  }

  getCustomerById(id) {
    return this.db.prepare("SELECT * FROM customers WHERE id = ? OR external_id = ?").get(id, id) || null;
  }

  addCustomer({ name, phone, remark = "New", isCustom = true }) {
    const cleanName = String(name || "").trim();
    if (!cleanName) {
      throw new Error("Customer name is required");
    }

    const norm = normalizePhoneNumber(phone, this.defaultCountryCode);
    if (!norm.valid) {
      throw new Error(norm.reason || "Invalid phone number");
    }

    const maxExt = this.db.prepare("SELECT COALESCE(MAX(external_id), 0) AS maxExt FROM customers").get().maxExt;
    const nextExtId = maxExt + 1;
    const now = new Date().toISOString();

    const result = this.db.prepare(`
      INSERT INTO customers (
        external_id, name, phone, normalized_phone, jid, phone_valid, phone_error,
        remark, is_custom, opted_out, sent_count, created_at
      ) VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, 0, 0, ?)
    `).run(
      nextExtId,
      cleanName,
      String(phone).trim(),
      norm.digits,
      norm.jid,
      String(remark || "New").trim(),
      isCustom ? 1 : 0,
      now
    );

    return this.getCustomerById(Number(result.lastInsertRowid));
  }

  importCustomers(entries = []) {
    if (!Array.isArray(entries)) {
      throw new Error("Expected an array of customers");
    }
    const added = [];
    const skipped = [];

    const existingPhones = new Set(
      this.db.prepare("SELECT normalized_phone FROM customers WHERE normalized_phone IS NOT NULL").all()
        .map((r) => r.normalized_phone)
    );

    this.transaction(() => {
      for (const entry of entries) {
        const cleanName = String(entry?.name || "").trim();
        const norm = normalizePhoneNumber(entry?.phone, this.defaultCountryCode);
        if (!cleanName || !norm.valid) {
          skipped.push({ entry, reason: !cleanName ? "Missing name" : norm.reason });
          continue;
        }
        if (existingPhones.has(norm.digits)) {
          skipped.push({ entry, reason: "Duplicate phone number" });
          continue;
        }
        existingPhones.add(norm.digits);
        added.push(this.addCustomer({
          name: cleanName,
          phone: entry.phone,
          remark: entry.remark || "Imported",
          isCustom: true
        }));
      }
    });

    return { addedCount: added.length, skippedCount: skipped.length, added, skipped };
  }

  deleteCustomer(id) {
    const existing = this.getCustomerById(id);
    if (!existing) return false;
    this.db.prepare("DELETE FROM customers WHERE id = ?").run(existing.id);
    return true;
  }

  markCustomerSent(customerId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE customers
      SET sent_count = sent_count + 1, last_sent_at = ?
      WHERE id = ?
    `).run(now, customerId);
  }

  resetAllSentCounts() {
    this.db.exec("UPDATE customers SET sent_count = 0, last_sent_at = NULL");
  }

  markOptOutByDigits(digits, optedOut = true) {
    if (!digits) return 0;
    const res = this.db.prepare(`
      UPDATE customers
      SET opted_out = ?
      WHERE normalized_phone = ?
    `).run(optedOut ? 1 : 0, digits);
    return res.changes;
  }

  createCampaign({ name, template, posterPath, posterMime, minDelayMs, maxDelayMs, jobs }) {
    const now = new Date().toISOString();

    return this.transaction(() => {
      const counts = {
        total: jobs.length,
        failed: jobs.filter((j) => j.status === "failed").length,
        skipped: jobs.filter((j) => j.status === "skipped").length
      };

      const campRes = this.db.prepare(`
        INSERT INTO campaigns (
          name, template, poster_path, poster_mime, status,
          total_count, sent_count, failed_count, skipped_count,
          min_delay_ms, max_delay_ms, created_at
        ) VALUES (?, ?, ?, ?, 'draft', ?, 0, ?, ?, ?, ?, ?)
      `).run(
        name,
        template,
        posterPath || null,
        posterMime || null,
        counts.total,
        counts.failed,
        counts.skipped,
        minDelayMs,
        maxDelayMs,
        now
      );

      const campaignId = Number(campRes.lastInsertRowid);
      const insertJob = this.db.prepare(`
        INSERT INTO campaign_jobs (
          campaign_id, customer_id, customer_name, phone, jid,
          message_text, status, attempts, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `);

      for (const job of jobs) {
        insertJob.run(
          campaignId,
          job.customerId,
          job.customerName,
          job.phone,
          job.jid || null,
          job.messageText,
          job.status,
          job.errorMessage || null,
          now
        );
      }

      return this.getCampaignById(campaignId);
    });
  }

  getCampaignById(id) {
    const campaign = this.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(id);
    if (!campaign) return null;
    const jobs = this.db.prepare(`
      SELECT * FROM campaign_jobs WHERE campaign_id = ? ORDER BY id ASC
    `).all(id);
    return { ...campaign, jobs };
  }

  listCampaigns(limit = 20) {
    return this.db.prepare(`
      SELECT * FROM campaigns ORDER BY id DESC LIMIT ?
    `).all(limit);
  }

  getNextQueuedJob(campaignId) {
    return this.db.prepare(`
      SELECT * FROM campaign_jobs
      WHERE campaign_id = ? AND status = 'queued'
      ORDER BY id ASC
      LIMIT 1
    `).get(campaignId) || null;
  }

  updateCampaignStatus(campaignId, status, timestamps = {}) {
    const fields = ["status = ?"];
    const params = [status];

    if (timestamps.startedAt !== undefined) {
      fields.push("started_at = ?");
      params.push(timestamps.startedAt);
    }
    if (timestamps.completedAt !== undefined) {
      fields.push("completed_at = ?");
      params.push(timestamps.completedAt);
    }

    params.push(campaignId);
    this.db.prepare(`UPDATE campaigns SET ${fields.join(", ")} WHERE id = ?`).run(...params);
  }

  syncCampaignCounters(campaignId) {
    const stats = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped
      FROM campaign_jobs
      WHERE campaign_id = ?
    `).get(campaignId);

    this.db.prepare(`
      UPDATE campaigns
      SET total_count = ?, sent_count = ?, failed_count = ?, skipped_count = ?
      WHERE id = ?
    `).run(
      stats.total || 0,
      stats.sent || 0,
      stats.failed || 0,
      stats.skipped || 0,
      campaignId
    );

    return this.db.prepare("SELECT * FROM campaigns WHERE id = ?").get(campaignId);
  }

  updateJob(jobId, { status, attempts, waMessageId, errorMessage, sentAt }) {
    const fields = ["status = ?"];
    const params = [status];

    if (attempts !== undefined) {
      fields.push("attempts = ?");
      params.push(attempts);
    }
    if (waMessageId !== undefined) {
      fields.push("wa_message_id = ?");
      params.push(waMessageId);
    }
    if (errorMessage !== undefined) {
      fields.push("error_message = ?");
      params.push(errorMessage);
    }
    if (sentAt !== undefined) {
      fields.push("sent_at = ?");
      params.push(sentAt);
    }

    params.push(jobId);
    this.db.prepare(`UPDATE campaign_jobs SET ${fields.join(", ")} WHERE id = ?`).run(...params);
  }

  cancelRemainingJobs(campaignId) {
    this.db.prepare(`
      UPDATE campaign_jobs
      SET status = 'cancelled', error_message = 'Campaign cancelled by user'
      WHERE campaign_id = ? AND status IN ('queued', 'sending')
    `).run(campaignId);
    return this.syncCampaignCounters(campaignId);
  }

  recoverInterruptedCampaigns() {
    // If server restarted mid-campaign, mark any 'running' campaign as 'paused' and 'sending' jobs back to 'queued'
    this.transaction(() => {
      this.db.exec(`UPDATE campaign_jobs SET status = 'queued' WHERE status = 'sending'`);
      this.db.exec(`UPDATE campaigns SET status = 'paused' WHERE status = 'running'`);
    });
  }
}
