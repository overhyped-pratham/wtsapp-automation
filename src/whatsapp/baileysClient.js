import { EventEmitter } from "node:events";
import fs from "node:fs";

const RECONNECT_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];

export class BaileysWhatsAppClient extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.sock = null;
    this.status = config.dryRun ? "dry_run" : "disconnected";
    this.qr = null;
    this.qrDataUrl = null;
    this.user = null;
    this.lastError = null;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.connectingPromise = null;
    this.manualDisconnect = false;
  }

  getState() {
    return {
      status: this.status,
      connected: this.status === "connected" || this.status === "dry_run",
      dryRun: Boolean(this.config.dryRun),
      qrDataUrl: this.qrDataUrl,
      user: this.user,
      lastError: this.lastError
    };
  }

  #setState(patch) {
    Object.assign(this, patch);
    this.emit("state", this.getState());
  }

  async connect() {
    if (this.config.dryRun) {
      this.#setState({
        status: "dry_run",
        qr: null,
        qrDataUrl: null,
        user: { id: "dry-run@s.whatsapp.net", name: "Dry-Run Simulator" },
        lastError: null
      });
      return this.getState();
    }

    if (this.status === "connected" && this.sock) {
      return this.getState();
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.manualDisconnect = false;
    clearTimeout(this.reconnectTimer);

    this.connectingPromise = this.#initSocket().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async #initSocket() {
    fs.mkdirSync(this.config.authDir, { recursive: true });

    let baileys;
    let pino;
    let QRCode;
    try {
      baileys = await import("@whiskeysockets/baileys");
      pino = (await import("pino")).default;
      QRCode = (await import("qrcode")).default;
    } catch (err) {
      const msg = `Missing npm packages (${err.message}). Run "npm install" first.`;
      this.#setState({ status: "error", lastError: msg });
      throw new Error(msg);
    }

    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    const {
      DisconnectReason,
      useMultiFileAuthState,
      fetchLatestBaileysVersion,
      Browsers
    } = baileys;

    this.#setState({ status: "connecting", lastError: null });

    const { state, saveCreds } = await useMultiFileAuthState(this.config.authDir);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest?.version;
    } catch {
      // Fallback to Baileys bundled WA Web version if version lookup is offline
      version = undefined;
    }

    const logger = pino({ level: "silent" });

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger,
      browser: Browsers?.macOS ? Browsers.macOS("Chrome") : ["A1 City Mart", "Chrome", "122.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000
    });

    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      if (this.sock !== sock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          this.#setState({
            status: "qr_ready",
            qr,
            qrDataUrl,
            lastError: null
          });
        } catch {
          this.#setState({ status: "qr_ready", qr, qrDataUrl: null });
        }
      }

      if (connection === "open") {
        this.reconnectAttempt = 0;
        const userInfo = sock.user
          ? {
              id: sock.user.id,
              name: sock.user.name || "WhatsApp Connected",
              phone: String(sock.user.id || "").split(":")[0].split("@")[0]
            }
          : null;

        this.#setState({
          status: "connected",
          qr: null,
          qrDataUrl: null,
          user: userInfo,
          lastError: null
        });
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMsg = lastDisconnect?.error?.message || "Connection closed";
        const isLoggedOut = statusCode === DisconnectReason?.loggedOut || statusCode === 401;

        this.sock = null;

        if (this.manualDisconnect) {
          this.#setState({ status: "disconnected", qr: null, qrDataUrl: null, user: null });
          return;
        }

        if (isLoggedOut) {
          this.#setState({
            status: "logged_out",
            qr: null,
            qrDataUrl: null,
            user: null,
            lastError: "WhatsApp session logged out. Scan QR or pair again."
          });
          return;
        }

        const delayMs = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
        this.reconnectAttempt += 1;

        this.#setState({
          status: "reconnecting",
          lastError: `${errorMsg} (retrying in ${Math.round(delayMs / 1000)}s)`
        });

        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          this.connect().catch((err) => {
            this.#setState({ status: "error", lastError: err.message });
          });
        }, delayMs);
      }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify" || !Array.isArray(messages)) return;
      for (const msg of messages) {
        if (msg.key?.fromMe) continue;
        const remoteJid = msg.key?.remoteJid || "";
        const text =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          msg.message?.imageMessage?.caption ||
          "";
        if (!remoteJid || !text) continue;

        const senderDigits = remoteJid.split("@")[0].split(":")[0].replace(/\D/g, "");
        this.emit("incoming-message", {
          jid: remoteJid,
          phoneDigits: senderDigits,
          text: text.trim(),
          timestamp: Date.now()
        });
      }
    });

    return this.getState();
  }

  async requestPairingCode(rawPhone) {
    if (this.config.dryRun) {
      return { code: "DRY-RUN0", phone: rawPhone };
    }

    const digits = String(rawPhone || "").replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      throw new Error("Enter full phone number with country code (e.g. 919826012345)");
    }

    if (!this.sock) {
      await this.connect();
    }

    if (!this.sock) {
      throw new Error("WhatsApp socket is not initialized yet");
    }

    if (this.sock.authState?.creds?.registered) {
      throw new Error("WhatsApp session is already paired/connected");
    }

    const normalized = digits.length === 10 ? `${this.config.defaultCountryCode}${digits}` : digits;
    const code = await this.sock.requestPairingCode(normalized);
    this.#setState({ status: "pairing_code_ready", lastError: null });
    return { code, phone: normalized };
  }

  async verifyNumber(digits) {
    if (this.config.dryRun) {
      return { exists: true, jid: `${digits}@s.whatsapp.net` };
    }
    if (!this.sock || this.status !== "connected") {
      throw new Error("WhatsApp is not connected");
    }

    try {
      const results = await this.sock.onWhatsApp(digits);
      if (!results) {
        return { exists: true, jid: `${digits}@s.whatsapp.net` };
      }
      const match = Array.isArray(results) ? results[0] : results;
      if (match && match.exists === false) {
        return { exists: false, jid: null };
      }
      return { exists: true, jid: match?.jid || `${digits}@s.whatsapp.net` };
    } catch {
      // Fall back to direct JID send if USync check times out temporarily
      return { exists: true, jid: `${digits}@s.whatsapp.net` };
    }
  }

  async sendMessage({ jid, text, imageBuffer = null, mimeType = "image/jpeg" }) {
    if (this.config.dryRun) {
      return {
        waMessageId: `DRY_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        remoteJid: jid
      };
    }

    if (!this.sock || this.status !== "connected") {
      throw new Error("WhatsApp is not connected");
    }

    const payload = imageBuffer
      ? { image: imageBuffer, caption: text, mimetype: mimeType }
      : { text };

    const result = await this.sock.sendMessage(jid, payload);
    return {
      waMessageId: result?.key?.id || null,
      remoteJid: result?.key?.remoteJid || jid
    };
  }

  async logout() {
    this.manualDisconnect = true;
    clearTimeout(this.reconnectTimer);

    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {
        // Socket may already be closed
      }
      try {
        this.sock.end?.(undefined);
      } catch {
        // Ignore
      }
      this.sock = null;
    }

    fs.rmSync(this.config.authDir, { recursive: true, force: true });
    this.reconnectAttempt = 0;
    this.#setState({
      status: this.config.dryRun ? "dry_run" : "disconnected",
      qr: null,
      qrDataUrl: null,
      user: null,
      lastError: null
    });
    return this.getState();
  }

  async shutdown() {
    this.manualDisconnect = true;
    clearTimeout(this.reconnectTimer);
    if (this.sock) {
      try {
        this.sock.end?.(undefined);
      } catch {
        // Ignore
      }
      this.sock = null;
    }
  }
}
