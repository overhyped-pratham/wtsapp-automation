import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const MAX_JSON_BODY_BYTES = 15 * 1024 * 1024;

function isAuthorized(req, expectedPassword) {
  if (!expectedPassword) return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;

  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const colonIdx = decoded.indexOf(":");
  const suppliedPassword = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;

  const a = Buffer.from(suppliedPassword, "utf8");
  const b = Buffer.from(expectedPassword, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });

    req.on("error", reject);
  });
}

export function createApp({ config, db, whatsapp, campaignRunner, posterStore }) {
  const sseClients = new Set();

  function broadcast(eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  whatsapp.on("state", (state) => broadcast("whatsapp:state", state));
  whatsapp.on("incoming-message", (msg) => {
    // Handle opt-out keywords automatically
    if (/^(stop|unsubscribe|cancel|quit)$/i.test(msg.text)) {
      const changed = db.markOptOutByDigits(msg.phoneDigits, true);
      if (changed > 0) {
        broadcast("customer:opted-out", { phoneDigits: msg.phoneDigits });
      }
    }
    broadcast("whatsapp:incoming", msg);
  });

  campaignRunner.on("campaign:created", (c) => broadcast("campaign:updated", c));
  campaignRunner.on("campaign:updated", (c) => broadcast("campaign:updated", c));
  campaignRunner.on("job:updated", (j) => broadcast("job:updated", j));
  campaignRunner.on("single:sent", (s) => broadcast("single:sent", s));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;
      const method = req.method || "GET";

      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,Authorization"
        });
        return res.end();
      }

      // Render health check must stay accessible even when APP_PASSWORD is enabled
      if (method === "GET" && pathname === "/api/health") {
        if (config.appPassword && !isAuthorized(req, config.appPassword)) {
          return sendJson(res, 200, { ok: true, authRequired: true });
        }
        return sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.round(process.uptime()),
          whatsapp: whatsapp.getState(),
          activeCampaignId: campaignRunner.getActiveCampaignId()
        });
      }

      if (!isAuthorized(req, config.appPassword)) {
        res.writeHead(401, {
          "WWW-Authenticate": 'Basic realm="A1 City Mart WhatsApp Sender"',
          "Content-Type": "application/json; charset=utf-8"
        });
        return res.end(JSON.stringify({ error: "Authentication required" }));
      }

      // Static frontend entry
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const htmlPath = path.join(config.rootDir, "a1_city_mart_whatsapp_sender.html");
        if (!fs.existsSync(htmlPath)) {
          return sendJson(res, 404, { error: "Frontend HTML file not found" });
        }
        const html = fs.readFileSync(htmlPath);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(html);
      }

      // SSE realtime event stream
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*"
        });
        res.write(`event: whatsapp:state\ndata: ${JSON.stringify(whatsapp.getState())}\n\n`);
        sseClients.add(res);

        const heartbeat = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch {
            clearInterval(heartbeat);
            sseClients.delete(res);
          }
        }, 20000);

        req.on("close", () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        return;
      }

      // WhatsApp Session routes
      if (method === "GET" && pathname === "/api/whatsapp/status") {
        return sendJson(res, 200, whatsapp.getState());
      }

      if (method === "POST" && pathname === "/api/whatsapp/connect") {
        const state = await whatsapp.connect();
        return sendJson(res, 200, state);
      }

      if (method === "POST" && pathname === "/api/whatsapp/pairing-code") {
        const body = await readJsonBody(req);
        const result = await whatsapp.requestPairingCode(body.phone);
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/whatsapp/logout") {
        const activeId = campaignRunner.getActiveCampaignId();
        if (activeId !== null) {
          await campaignRunner.pauseCampaign(activeId);
        }
        const state = await whatsapp.logout();
        return sendJson(res, 200, state);
      }

      // Settings routes
      if (method === "GET" && pathname === "/api/settings") {
        const settings = db.getAllSettings();
        const activePoster = posterStore.getActivePoster();
        return sendJson(res, 200, {
          template: settings.template,
          senderPhone: settings.senderPhone,
          hasPoster: Boolean(activePoster),
          posterName: activePoster?.posterName || null,
          posterMime: activePoster?.posterMime || null
        });
      }

      if (method === "PUT" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        if (typeof body.template === "string") {
          db.setSetting("template", body.template);
        }
        if (typeof body.senderPhone === "string") {
          db.setSetting("sender_phone", body.senderPhone.replace(/\D/g, ""));
        }
        return sendJson(res, 200, db.getAllSettings());
      }

      // Poster routes
      if (method === "GET" && pathname === "/api/poster") {
        const poster = posterStore.getActivePoster();
        if (!poster) return sendJson(res, 404, { error: "No active poster" });
        res.writeHead(200, {
          "Content-Type": poster.posterMime,
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        });
        return res.end(poster.buffer);
      }

      if (method === "POST" && pathname === "/api/poster") {
        const body = await readJsonBody(req);
        const saved = posterStore.saveFromDataUrl(body.dataUrl, body.fileName || "promotional-poster.jpg");
        return sendJson(res, 200, {
          ok: true,
          posterName: saved.posterName,
          posterMime: saved.posterMime,
          sizeBytes: saved.sizeBytes
        });
      }

      if (method === "DELETE" && pathname === "/api/poster") {
        posterStore.clear();
        return sendJson(res, 200, { ok: true });
      }

      // Customer routes
      if (method === "GET" && pathname === "/api/customers") {
        const filter = url.searchParams.get("filter") || "all";
        const search = url.searchParams.get("search") || "";
        return sendJson(res, 200, db.listCustomers({ filter, search }));
      }

      if (method === "POST" && pathname === "/api/customers") {
        const body = await readJsonBody(req);
        const created = db.addCustomer({
          name: body.name,
          phone: body.phone,
          remark: body.remark || "New",
          isCustom: true
        });
        return sendJson(res, 201, created);
      }

      if (method === "POST" && pathname === "/api/customers/import") {
        const body = await readJsonBody(req);
        const result = db.importCustomers(body.customers);
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/customers/reset-sent") {
        db.resetAllSentCounts();
        return sendJson(res, 200, { ok: true, ...db.listCustomers() });
      }

      const customerDeleteMatch = /^\/api\/customers\/(\d+)$/.exec(pathname);
      if (method === "DELETE" && customerDeleteMatch) {
        const deleted = db.deleteCustomer(Number(customerDeleteMatch[1]));
        if (!deleted) return sendJson(res, 404, { error: "Customer not found" });
        return sendJson(res, 200, { ok: true });
      }

      // Direct single send
      if (method === "POST" && pathname === "/api/send-one") {
        const body = await readJsonBody(req);
        const result = await campaignRunner.sendSingle({
          customerId: body.customerId,
          phone: body.phone,
          name: body.name,
          message: body.message,
          includePoster: body.includePoster !== false
        });
        return sendJson(res, 200, result);
      }

      // Campaign routes
      if (method === "GET" && pathname === "/api/campaigns") {
        return sendJson(res, 200, {
          activeCampaignId: campaignRunner.getActiveCampaignId(),
          campaigns: db.listCampaigns()
        });
      }

      if (method === "POST" && pathname === "/api/campaigns") {
        const body = await readJsonBody(req);
        const campaign = campaignRunner.createCampaign({
          name: body.name,
          filter: body.filter || "pending",
          customerIds: body.customerIds,
          template: body.template,
          includePoster: body.includePoster !== false,
          minDelayMs: body.minDelayMs,
          maxDelayMs: body.maxDelayMs
        });

        if (body.autoStart) {
          const started = campaignRunner.startCampaign(campaign.id);
          return sendJson(res, 201, started);
        }
        return sendJson(res, 201, campaign);
      }

      const campaignActionMatch = /^\/api\/campaigns\/(\d+)(?:\/(start|pause|resume|cancel))?$/.exec(pathname);
      if (campaignActionMatch) {
        const campaignId = Number(campaignActionMatch[1]);
        const action = campaignActionMatch[2];

        if (method === "GET" && !action) {
          const camp = db.getCampaignById(campaignId);
          if (!camp) return sendJson(res, 404, { error: "Campaign not found" });
          return sendJson(res, 200, camp);
        }

        if (method === "POST" && (action === "start" || action === "resume")) {
          const updated = campaignRunner.startCampaign(campaignId);
          return sendJson(res, 200, updated);
        }

        if (method === "POST" && action === "pause") {
          const updated = await campaignRunner.pauseCampaign(campaignId);
          return sendJson(res, 200, updated);
        }

        if (method === "POST" && action === "cancel") {
          const updated = await campaignRunner.cancelCampaign(campaignId);
          return sendJson(res, 200, updated);
        }
      }

      return sendJson(res, 404, { error: "Route not found" });
    } catch (error) {
      const status = error.statusCode || (error.message?.includes("not found") ? 404 : 400);
      return sendJson(res, status, { error: error.message || "Internal server error" });
    }
  });

  return {
    server,
    async listen(port = config.port, host = config.host) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      return server.address();
    },
    async close() {
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // Ignore
        }
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
