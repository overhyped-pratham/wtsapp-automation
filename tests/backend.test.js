import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { AutomationDatabase } from "../src/db/database.js";
import { CampaignRunner } from "../src/services/campaignRunner.js";
import { PosterStore } from "../src/services/posterStore.js";
import { normalizePhoneNumber, renderMessageTemplate } from "../src/utils/phone.js";
import { BaileysWhatsAppClient } from "../src/whatsapp/baileysClient.js";

class MockWhatsAppClient extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.sentMessages = [];
    this.unregisteredPhones = new Set();
    this.failOncePhones = new Set();
  }

  getState() {
    return {
      status: this.connected ? "connected" : "disconnected",
      connected: this.connected,
      dryRun: false,
      qrDataUrl: null,
      user: this.connected ? { id: "919800000000@s.whatsapp.net", name: "Test Shop", phone: "919800000000" } : null,
      lastError: null
    };
  }

  async connect() {
    this.connected = true;
    this.emit("state", this.getState());
    return this.getState();
  }

  async logout() {
    this.connected = false;
    this.emit("state", this.getState());
    return this.getState();
  }

  async verifyNumber(digits) {
    if (this.unregisteredPhones.has(digits)) {
      return { exists: false, jid: null };
    }
    return { exists: true, jid: `${digits}@s.whatsapp.net` };
  }

  async sendMessage({ jid, text, imageBuffer, mimeType }) {
    const digits = jid.split("@")[0];
    if (this.failOncePhones.has(digits)) {
      this.failOncePhones.delete(digits);
      throw new Error("Transient socket error");
    }
    const record = {
      jid,
      text,
      hasImage: Boolean(imageBuffer),
      mimeType,
      waMessageId: `MOCK_${this.sentMessages.length + 1}`
    };
    this.sentMessages.push(record);
    return { waMessageId: record.waMessageId, remoteJid: jid };
  }
}

const tempDirs = [];

function createTestEnv(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a1-wa-test-"));
  tempDirs.push(tmpDir);
  const config = loadConfig({
    dataDir: tmpDir,
    minDelayMs: 10,
    maxDelayMs: 20,
    maxRetries: 1,
    ...overrides
  });
  const db = new AutomationDatabase(config.dbPath, config.defaultCountryCode);
  const posterStore = new PosterStore(config, db);
  const whatsapp = new MockWhatsAppClient();
  const campaignRunner = new CampaignRunner({ config, db, whatsapp, posterStore });
  const app = createApp({ config, db, whatsapp, campaignRunner, posterStore });
  return { tmpDir, config, db, posterStore, whatsapp, campaignRunner, app };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phone & Template Utilities", () => {
  it("normalizes Indian 10-digit, 0-prefixed, and 91-prefixed numbers", () => {
    const a = normalizePhoneNumber("98260-12345");
    assert.equal(a.valid, true);
    assert.equal(a.digits, "919826012345");
    assert.equal(a.jid, "919826012345@s.whatsapp.net");

    const b = normalizePhoneNumber("09826012345");
    assert.equal(b.valid, true);
    assert.equal(b.digits, "919826012345");

    const c = normalizePhoneNumber("+91 9826012345");
    assert.equal(c.valid, true);
    assert.equal(c.digits, "919826012345");

    const invalidShort = normalizePhoneNumber("626559352");
    assert.equal(invalidShort.valid, false);
  });

  it("binds to 0.0.0.0 automatically on Render even if HOST is 127.0.0.1", () => {
    const prevRender = process.env.RENDER;
    const prevHost = process.env.HOST;
    try {
      process.env.RENDER = "true";
      process.env.HOST = "127.0.0.1";
      assert.equal(loadConfig().host, "0.0.0.0");
    } finally {
      if (prevRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = prevRender;
      if (prevHost === undefined) delete process.env.HOST;
      else process.env.HOST = prevHost;
    }
  });

  it("renders [Customer Name] and Handlebars placeholders", () => {
    const rendered = renderMessageTemplate("Hello [Customer Name] ({{remark}})!", {
      name: "Chanchal",
      remark: "Visit"
    });
    assert.equal(rendered, "Hello Chanchal (Visit)!");
  });
});

describe("Database & Campaign Automation", () => {
  it("seeds 100 default customers and handles opt-out and deduplication", async () => {
    const { db, whatsapp, campaignRunner } = createTestEnv();
    try {
      const list = db.listCustomers();
      assert.equal(list.customers.length, 100);
      assert.equal(list.summary.invalid, 2); // IDs 46 and 74 have 9-digit numbers

      // Mark one customer as opted-out and test campaign with duplicate phone (IDs 68 & 70 share 9754979794)
      db.markOptOutByDigits("919301904923", true); // ID 1 (Chanchal)

      // Test unregistered number & retry
      whatsapp.unregisteredPhones.add("919109061437"); // ID 2
      whatsapp.failOncePhones.add("918878122960"); // ID 3 should succeed on retry

      const campaign = campaignRunner.createCampaign({
        name: "Test Blast",
        customerIds: [1, 2, 3, 46, 68, 70],
        template: "Hi [Customer Name]!",
        includePoster: false,
        minDelayMs: 500,
        maxDelayMs: 500
      });

      assert.equal(campaign.total_count, 6);
      // ID 1 = skipped (opted out), ID 46 = failed (9 digits), ID 70 = skipped (duplicate of 68)
      assert.equal(campaign.skipped_count, 2);
      assert.equal(campaign.failed_count, 1);

      // Override delay to 5ms directly in DB for fast unit test execution
      db.db.prepare("UPDATE campaigns SET min_delay_ms = 5, max_delay_ms = 5 WHERE id = ?").run(campaign.id);

      campaignRunner.startCampaign(campaign.id);
      await campaignRunner.activeLoopPromise;

      const done = db.getCampaignById(campaign.id);
      assert.equal(done.status, "completed");
      assert.equal(done.sent_count, 2); // ID 3 (after retry) + ID 68
      assert.equal(done.skipped_count, 3); // ID 1 (opt-out) + ID 70 (dup) + ID 2 (unregistered)
      assert.equal(done.failed_count, 1); // ID 46 (invalid 9-digit)
      assert.equal(whatsapp.sentMessages.length, 2);
      assert.equal(whatsapp.sentMessages[0].text, "Hi Charu Lata!");
    } finally {
      db.close();
    }
  });

  it("handles HTTP API, poster upload, single send, and SSE opt-out", async () => {
    const { db, whatsapp, app } = createTestEnv();
    const addr = await app.listen(0, "127.0.0.1");
    const baseUrl = `http://${addr.address}:${addr.port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.whatsapp.connected, true);

      // Upload a 1x1 PNG poster
      const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const posterRes = await fetch(`${baseUrl}/api/poster`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dataUrl: `data:image/png;base64,${tinyPngBase64}`,
          fileName: "offer.png"
        })
      });
      assert.equal(posterRes.status, 200);

      // Single send with poster attached
      const sendRes = await fetch(`${baseUrl}/api/send-one`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId: 3, includePoster: true })
      });
      assert.equal(sendRes.status, 200);
      const sendBody = await sendRes.json();
      assert.equal(sendBody.usedPoster, true);
      assert.equal(whatsapp.sentMessages.length, 1);
      assert.equal(whatsapp.sentMessages[0].hasImage, true);
      assert.equal(whatsapp.sentMessages[0].mimeType, "image/png");

      // Incoming STOP message marks customer opted_out
      whatsapp.emit("incoming-message", {
        jid: "918878122960@s.whatsapp.net",
        phoneDigits: "918878122960",
        text: "STOP"
      });
      const updatedCustomer = db.getCustomerById(3);
      assert.equal(updatedCustomer.opted_out, 1);
      assert.equal(updatedCustomer.sent_count, 1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("enforces APP_PASSWORD Basic Auth while keeping /api/health accessible for Render", async () => {
    const { db, app } = createTestEnv({ appPassword: "secret-shop-password" });
    const addr = await app.listen(0, "127.0.0.1");
    const baseUrl = `http://${addr.address}:${addr.port}`;

    try {
      const unauthHealth = await fetch(`${baseUrl}/api/health`);
      assert.equal(unauthHealth.status, 200);
      assert.deepEqual(await unauthHealth.json(), { ok: true, authRequired: true });

      const unauthCustomers = await fetch(`${baseUrl}/api/customers`);
      assert.equal(unauthCustomers.status, 401);

      const authHeader = `Basic ${Buffer.from("admin:secret-shop-password").toString("base64")}`;
      const authCustomers = await fetch(`${baseUrl}/api/customers`, {
        headers: { Authorization: authHeader }
      });
      assert.equal(authCustomers.status, 200);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("clears authDir and automatically triggers connect() to generate a new QR on logout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a1-logout-test-"));
    tempDirs.push(tmpDir);
    const authDir = path.join(tmpDir, "auth_info_baileys");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), JSON.stringify({ registered: true, me: { id: "919999999999@s.whatsapp.net" } }));

    const client = new BaileysWhatsAppClient({ dryRun: false, authDir, defaultCountryCode: "91" });
    let connectCalled = 0;
    client.connect = async () => {
      connectCalled += 1;
      client.qrDataUrl = "data:image/png;base64,NEWQR";
      client.status = "qr_ready";
      client.emit("state", client.getState());
      return client.getState();
    };

    const nextState = await client.logout();
    assert.equal(connectCalled, 1);
    assert.equal(fs.existsSync(authDir), false);
    assert.equal(nextState.status, "qr_ready");
    assert.equal(nextState.qrDataUrl, "data:image/png;base64,NEWQR");
  });

  it("preserves QR-logged-in session (registered=false with creds.account) across reconnects and blocks accidental pairing overwrite", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a1-persist-test-"));
    tempDirs.push(tmpDir);
    const authDir = path.join(tmpDir, "auth_info_baileys");
    fs.mkdirSync(authDir, { recursive: true });
    const credsPath = path.join(authDir, "creds.json");
    fs.writeFileSync(credsPath, JSON.stringify({
      registered: false,
      me: { id: "919644523146:30@s.whatsapp.net", lid: "123@lid" },
      account: { details: "signed-device-identity" }
    }));

    const client = new BaileysWhatsAppClient({ dryRun: false, authDir, defaultCountryCode: "91" });
    assert.equal(client.hasPersistedSession(), true);
    await assert.rejects(() => client.requestPairingCode("919826012345"), /already logged in/i);
    assert.equal(fs.existsSync(credsPath), true);
  });
});
