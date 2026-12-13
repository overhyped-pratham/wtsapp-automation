import { EventEmitter } from "node:events";
import fs from "node:fs";
import { normalizePhoneNumber, renderMessageTemplate } from "../utils/phone.js";

export class CampaignRunner extends EventEmitter {
  constructor({ config, db, whatsapp, posterStore }) {
    super();
    this.config = config;
    this.db = db;
    this.whatsapp = whatsapp;
    this.posterStore = posterStore;
    this.activeCampaignId = null;
    this.activeLoopPromise = null;
    this.abortController = null;
  }

  isRunning() {
    return this.activeCampaignId !== null;
  }

  getActiveCampaignId() {
    return this.activeCampaignId;
  }

  createCampaign({
    name,
    filter = "pending",
    customerIds = null,
    template = null,
    includePoster = true,
    minDelayMs = this.config.minDelayMs,
    maxDelayMs = this.config.maxDelayMs
  } = {}) {
    const settings = this.db.getAllSettings();
    const resolvedTemplate = (template ?? settings.template ?? "").trim();
    if (!resolvedTemplate) {
      throw new Error("Message template cannot be empty");
    }

    const safeMinDelay = Math.max(500, Number(minDelayMs) || this.config.minDelayMs);
    const safeMaxDelay = Math.max(safeMinDelay, Number(maxDelayMs) || this.config.maxDelayMs);

    let targets;
    if (Array.isArray(customerIds) && customerIds.length > 0) {
      targets = customerIds
        .map((id) => this.db.getCustomerById(Number(id)))
        .filter(Boolean);
    } else {
      const listFilter = filter === "all" ? "all" : "pending";
      targets = this.db.listCustomers({ filter: listFilter }).customers;
    }

    if (targets.length === 0) {
      throw new Error("No matching customers found for campaign");
    }

    const seenPhones = new Set();
    const jobs = targets.map((customer) => {
      const norm = normalizePhoneNumber(customer.phone, this.config.defaultCountryCode);
      const messageText = renderMessageTemplate(resolvedTemplate, customer);

      if (customer.opted_out) {
        return {
          customerId: customer.id,
          customerName: customer.name,
          phone: customer.phone,
          jid: norm.jid || null,
          messageText,
          status: "skipped",
          errorMessage: "Customer opted out (STOP)"
        };
      }

      if (!norm.valid) {
        return {
          customerId: customer.id,
          customerName: customer.name,
          phone: customer.phone,
          jid: null,
          messageText,
          status: "failed",
          errorMessage: norm.reason || "Invalid phone number"
        };
      }

      if (seenPhones.has(norm.digits)) {
        return {
          customerId: customer.id,
          customerName: customer.name,
          phone: customer.phone,
          jid: norm.jid,
          messageText,
          status: "skipped",
          errorMessage: "Duplicate phone number in campaign"
        };
      }

      seenPhones.add(norm.digits);
      return {
        customerId: customer.id,
        customerName: customer.name,
        phone: norm.digits,
        jid: norm.jid,
        messageText,
        status: "queued",
        errorMessage: null
      };
    });

    const activePoster = includePoster ? this.posterStore.getActivePoster() : null;
    const campaignName =
      String(name || "").trim() ||
      `Campaign ${new Date().toLocaleString("en-IN", { hour12: true })}`;

    const campaign = this.db.createCampaign({
      name: campaignName,
      template: resolvedTemplate,
      posterPath: activePoster?.posterPath || null,
      posterMime: activePoster?.posterMime || null,
      minDelayMs: safeMinDelay,
      maxDelayMs: safeMaxDelay,
      jobs
    });

    this.emit("campaign:created", campaign);
    return campaign;
  }

  async sendSingle({ customerId, phone, name, message, includePoster = true }) {
    const waState = this.whatsapp.getState();
    if (!waState.connected) {
      throw new Error("WhatsApp is not connected. Scan QR or pair your phone first.");
    }

    let customer = null;
    if (customerId !== undefined && customerId !== null) {
      customer = this.db.getCustomerById(Number(customerId));
      if (!customer) {
        throw new Error(`Customer #${customerId} not found`);
      }
    }

    const targetPhone = phone || customer?.phone;
    const targetName = name || customer?.name || "Customer";
    const norm = normalizePhoneNumber(targetPhone, this.config.defaultCountryCode);
    if (!norm.valid) {
      throw new Error(norm.reason || "Invalid phone number");
    }

    if (customer?.opted_out) {
      throw new Error(`${customer.name} has opted out of messages`);
    }

    const template = this.db.getAllSettings().template;
    const finalMessage = message ? String(message) : renderMessageTemplate(template, {
      name: targetName,
      phone: targetPhone,
      remark: customer?.remark
    });

    let targetJid = norm.jid;
    if (this.config.verifyNumbersBeforeSend) {
      const check = await this.whatsapp.verifyNumber(norm.digits);
      if (!check.exists) {
        throw new Error(`${norm.e164} is not registered on WhatsApp`);
      }
      if (check.jid) targetJid = check.jid;
    }

    const poster = includePoster ? this.posterStore.getActivePoster() : null;
    const sent = await this.whatsapp.sendMessage({
      jid: targetJid,
      text: finalMessage,
      imageBuffer: poster?.buffer || null,
      mimeType: poster?.posterMime || "image/jpeg"
    });

    if (customer) {
      this.db.markCustomerSent(customer.id);
    }

    const summary = this.db.listCustomers().summary;
    this.emit("single:sent", {
      customerId: customer?.id || null,
      phone: norm.e164,
      waMessageId: sent.waMessageId,
      summary
    });

    return {
      ok: true,
      customerId: customer?.id || null,
      phone: norm.e164,
      jid: sent.remoteJid,
      waMessageId: sent.waMessageId,
      usedPoster: Boolean(poster),
      summary
    };
  }

  startCampaign(campaignId) {
    const campaign = this.db.getCampaignById(Number(campaignId));
    if (!campaign) {
      throw new Error(`Campaign #${campaignId} not found`);
    }

    if (this.activeCampaignId !== null && this.activeCampaignId !== campaign.id) {
      throw new Error(`Campaign #${this.activeCampaignId} is already running. Pause or cancel it first.`);
    }

    if (this.activeCampaignId === campaign.id) {
      return campaign;
    }

    if (campaign.status === "completed" || campaign.status === "cancelled") {
      throw new Error(`Campaign #${campaign.id} is already ${campaign.status}`);
    }

    const waState = this.whatsapp.getState();
    if (!waState.connected) {
      throw new Error("WhatsApp is not connected. Scan QR or pair your phone first.");
    }

    const queuedCount = campaign.jobs.filter((j) => j.status === "queued").length;
    if (queuedCount === 0) {
      this.db.updateCampaignStatus(campaign.id, "completed", {
        startedAt: campaign.started_at || new Date().toISOString(),
        completedAt: new Date().toISOString()
      });
      const updated = this.db.getCampaignById(campaign.id);
      this.emit("campaign:updated", updated);
      return updated;
    }

    this.activeCampaignId = campaign.id;
    this.abortController = new AbortController();

    this.db.updateCampaignStatus(campaign.id, "running", {
      startedAt: campaign.started_at || new Date().toISOString(),
      completedAt: null
    });

    const runningCampaign = this.db.getCampaignById(campaign.id);
    this.emit("campaign:updated", runningCampaign);

    this.activeLoopPromise = this.#runLoop(campaign.id, this.abortController.signal)
      .finally(() => {
        if (this.activeCampaignId === campaign.id) {
          this.activeCampaignId = null;
          this.abortController = null;
          this.activeLoopPromise = null;
        }
      });

    return runningCampaign;
  }

  async pauseCampaign(campaignId) {
    const id = Number(campaignId);
    const campaign = this.db.getCampaignById(id);
    if (!campaign) throw new Error(`Campaign #${id} not found`);

    if (this.activeCampaignId === id && this.abortController) {
      this.abortController.abort("paused");
      await this.activeLoopPromise?.catch(() => {});
    }

    this.db.updateCampaignStatus(id, "paused");
    const updated = this.db.getCampaignById(id);
    this.emit("campaign:updated", updated);
    return updated;
  }

  async cancelCampaign(campaignId) {
    const id = Number(campaignId);
    const campaign = this.db.getCampaignById(id);
    if (!campaign) throw new Error(`Campaign #${id} not found`);

    if (this.activeCampaignId === id && this.abortController) {
      this.abortController.abort("cancelled");
      await this.activeLoopPromise?.catch(() => {});
    }

    this.db.cancelRemainingJobs(id);
    this.db.updateCampaignStatus(id, "cancelled", {
      completedAt: new Date().toISOString()
    });
    const updated = this.db.getCampaignById(id);
    this.emit("campaign:updated", updated);
    return updated;
  }

  async #runLoop(campaignId, signal) {
    const campaign = this.db.getCampaignById(campaignId);
    if (!campaign) return;

    const posterBuffer =
      campaign.poster_path && fs.existsSync(campaign.poster_path)
        ? fs.readFileSync(campaign.poster_path)
        : null;

    while (!signal.aborted) {
      const nextJob = this.db.getNextQueuedJob(campaignId);
      if (!nextJob) {
        this.db.syncCampaignCounters(campaignId);
        this.db.updateCampaignStatus(campaignId, "completed", {
          completedAt: new Date().toISOString()
        });
        this.emit("campaign:updated", this.db.getCampaignById(campaignId));
        return;
      }

      if (!this.whatsapp.getState().connected) {
        this.db.updateCampaignStatus(campaignId, "paused");
        this.emit("campaign:updated", this.db.getCampaignById(campaignId));
        return;
      }

      await this.#processJob(campaign, nextJob, posterBuffer, signal);

      if (signal.aborted) break;

      const hasMore = this.db.getNextQueuedJob(campaignId);
      if (!hasMore) {
        this.db.syncCampaignCounters(campaignId);
        this.db.updateCampaignStatus(campaignId, "completed", {
          completedAt: new Date().toISOString()
        });
        this.emit("campaign:updated", this.db.getCampaignById(campaignId));
        return;
      }

      const delayMs = this.#randomDelay(campaign.min_delay_ms, campaign.max_delay_ms);
      await this.#sleep(delayMs, signal);
    }
  }

  async #processJob(campaign, job, posterBuffer, signal) {
    this.db.updateJob(job.id, { status: "sending", attempts: job.attempts + 1 });
    this.emit("job:updated", { campaignId: campaign.id, jobId: job.id, status: "sending" });

    let targetJid = job.jid;
    let attempts = job.attempts;
    const maxAttempts = 1 + Math.max(0, this.config.maxRetries);

    while (attempts < maxAttempts) {
      if (signal.aborted) {
        this.db.updateJob(job.id, { status: "queued" });
        return;
      }

      attempts += 1;
      try {
        if (this.config.verifyNumbersBeforeSend) {
          const check = await this.whatsapp.verifyNumber(job.phone);
          if (!check.exists) {
            this.db.updateJob(job.id, {
              status: "skipped",
              attempts,
              errorMessage: "Number not registered on WhatsApp"
            });
            const updatedCamp = this.db.syncCampaignCounters(campaign.id);
            this.emit("job:updated", { campaignId: campaign.id, jobId: job.id, status: "skipped" });
            this.emit("campaign:updated", updatedCamp);
            return;
          }
          if (check.jid) targetJid = check.jid;
        }

        const result = await this.whatsapp.sendMessage({
          jid: targetJid,
          text: job.message_text,
          imageBuffer: posterBuffer,
          mimeType: campaign.poster_mime || "image/jpeg"
        });

        this.db.updateJob(job.id, {
          status: "sent",
          attempts,
          waMessageId: result.waMessageId,
          errorMessage: null,
          sentAt: new Date().toISOString()
        });
        this.db.markCustomerSent(job.customer_id);

        const updatedCamp = this.db.syncCampaignCounters(campaign.id);
        this.emit("job:updated", {
          campaignId: campaign.id,
          jobId: job.id,
          customerId: job.customer_id,
          status: "sent",
          waMessageId: result.waMessageId
        });
        this.emit("campaign:updated", updatedCamp);
        return;
      } catch (error) {
        const msg = error?.message || "Send failed";
        const disconnected = !this.whatsapp.getState().connected;

        if (disconnected) {
          this.db.updateJob(job.id, { status: "queued", attempts, errorMessage: msg });
          this.db.updateCampaignStatus(campaign.id, "paused");
          this.emit("campaign:updated", this.db.getCampaignById(campaign.id));
          this.abortController?.abort("disconnected");
          return;
        }

        if (attempts >= maxAttempts) {
          this.db.updateJob(job.id, {
            status: "failed",
            attempts,
            errorMessage: msg
          });
          const updatedCamp = this.db.syncCampaignCounters(campaign.id);
          this.emit("job:updated", {
            campaignId: campaign.id,
            jobId: job.id,
            customerId: job.customer_id,
            status: "failed",
            errorMessage: msg
          });
          this.emit("campaign:updated", updatedCamp);
          return;
        }

        await this.#sleep(Math.min(15000, 3000 * attempts), signal);
      }
    }
  }

  #randomDelay(minMs, maxMs) {
    if (maxMs <= minMs) return minMs;
    return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  }

  #sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
