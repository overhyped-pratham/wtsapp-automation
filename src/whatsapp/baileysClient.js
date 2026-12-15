import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

const RECONNECT_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];

export class BaileysWhatsAppClient extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.sock = null;
    this.status = config.dryRun ? "dry_run" : "disconnected";
    this.qr = null;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.user = null;
    this.lastError = null;
    this.reconnectAttempt = 0;
    this.logoutResetCount = 0;
    this.versionFetched = false;
    this.cachedWaVersion = undefined;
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
      pairingCode: this.pairingCode,
      user: this.user,
      lastError: this.lastError
    };
  }

  hasPersistedSession() {
    const credsPath = path.join(this.config.authDir, "creds.json");
    if (!fs.existsSync(credsPath)) return false;
    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      return Boolean(creds?.registered || creds?.account);
    } catch {
      return false;
    }
  }

  #cleanStaleAuthIfUnregistered() {
    const credsPath = path.join(this.config.authDir, "creds.json");
    if (!fs.existsSync(credsPath)) return false;

    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      // Only wipe an abandoned pairing-code attempt (creds.me without creds.account or registered=true).
      // QR-code logins store creds.account + creds.me while leaving creds.registered === false.
      const hasCompletedAuth = Boolean(creds?.registered || creds?.account);
      if (!hasCompletedAuth && creds?.me) {
        fs.rmSync(this.config.authDir, { recursive: true, force: true });
        fs.mkdirSync(this.config.authDir, { recursive: true });
        return true;
      }
      return false;
    } catch {
      fs.rmSync(this.config.authDir, { recursive: true, force: true });
      fs.mkdirSync(this.config.authDir, { recursive: true });
      return true;
    }
  }

  async #resetForFreshPairing() {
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
    fs.rmSync(this.config.authDir, { recursive: true, force: true });
    fs.mkdirSync(this.config.authDir, { recursive: true });
    this.reconnectAttempt = 0;
    this.manualDisconnect = false;
  }

  async #waitUntilPairReady(timeoutMs = 15000) {
    if (this.status === "qr_ready" && (this.qrDataUrl || this.qr)) {
      return;
    }
    if (this.sock?.ws?.isOpen && (this.status === "qr_ready" || this.qr)) {
      return;
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.off("state", onState);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.sock?.ws?.isOpen) {
          resolve();
        } else {
          reject(new Error("Timed out waiting for WhatsApp connection to open"));
        }
      }, timeoutMs);

      const onState = (state) => {
        if (settled) return;
        if (state.status === "qr_ready" || (this.sock?.ws?.isOpen && state.status !== "connecting")) {
          settled = true;
          cleanup();
          resolve();
        } else if (state.status === "error" || state.status === "logged_out") {
          settled = true;
          cleanup();
          reject(new Error(state.lastError || "WhatsApp connection failed"));
        }
      };

      this.on("state", onState);
    });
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

    this.#setState({ status: "connecting", lastError: null, pairingCode: null });
    this.#cleanStaleAuthIfUnregistered();

    const { state, saveCreds } = await useMultiFileAuthState(this.config.authDir);
    if (!this.versionFetched) {
      this.versionFetched = true;
      try {
        const latest = await Promise.race([
          fetchLatestBaileysVersion({ signal: AbortSignal.timeout(2000) }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Version lookup timeout")), 2000))
        ]);
        this.cachedWaVersion = latest?.version;
      } catch {
        // Fallback to Baileys bundled WA Web version if version lookup is offline
        this.cachedWaVersion = undefined;
      }
    }
    const version = this.cachedWaVersion;

    const logger = pino({ level: "warn" });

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
        this.logoutResetCount = 0;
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
        this.logoutResetCount = 0;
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
          pairingCode: null,
          user: userInfo,
          lastError: null
        });
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMsg = lastDisconnect?.error?.message || "Connection closed";
        const isLoggedOut = statusCode === DisconnectReason?.loggedOut || statusCode === 401;
        const isReplaced = statusCode === DisconnectReason?.connectionReplaced || statusCode === 440;
        const isRestartRequired = statusCode === DisconnectReason?.restartRequired || statusCode === 515;

        this.sock = null;

        if (this.manualDisconnect) {
          this.#setState({ status: "disconnected", qr: null, qrDataUrl: null, pairingCode: null, user: null });
          return;
        }

        if (isReplaced) {
          // Keep authDir intact and stop fighting the other instance so WhatsApp does not force-logout (401).
          this.#setState({
            status: "connection_replaced",
            qr: null,
            qrDataUrl: null,
            pairingCode: null,
            lastError: "WhatsApp session opened on another server/window. Click Connect WhatsApp to resume here."
          });
          return;
        }

        if (isLoggedOut) {
          fs.rmSync(this.config.authDir, { recursive: true, force: true });
          const shouldAutoGenerateQr = this.logoutResetCount < 2;
          this.logoutResetCount += 1;

          this.#setState({
            status: "logged_out",
            qr: null,
            qrDataUrl: null,
            pairingCode: null,
            user: null,
            lastError: shouldAutoGenerateQr
              ? "Device unlinked from WhatsApp. Generating a new QR code..."
              : "WhatsApp session logged out. Click Connect WhatsApp to generate a QR code."
          });

          if (shouldAutoGenerateQr) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.connect().catch((err) => {
                this.#setState({ status: "error", lastError: err.message });
              });
            }, 800);
          }
          return;
        }

        // Preserve authDir across 515 restartRequired, 500, 408, 428, 503, and network drops.
        const delayMs = isRestartRequired
          ? 300
          : RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
        if (!isRestartRequired) {
          this.reconnectAttempt += 1;
        }

        this.#setState({
          status: "reconnecting",
          lastError: isRestartRequired
            ? "Completing WhatsApp pairing..."
            : `${errorMsg} (retrying in ${Math.round(delayMs / 1000)}s)`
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
      throw new Error("Enter 10-digit mobile number or full number with country code (e.g. 919826012345)");
    }

    if (this.status === "connected" || this.hasPersistedSession()) {
      throw new Error("WhatsApp session is already logged in. Click Logout first to link a different number.");
    }

    const creds = this.sock?.authState?.creds;
    const isAbandonedPairingCreds = Boolean(creds?.me && !creds?.registered && !creds?.account);
    const needsFreshSocket =
      !this.sock ||
      !this.sock.ws?.isOpen ||
      isAbandonedPairingCreds;

    if (needsFreshSocket) {
      await this.#resetForFreshPairing();
      await this.connect();
      await this.#waitUntilPairReady(15000);
    }

    if (!this.sock || !this.sock.ws?.isOpen) {
      throw new Error("WhatsApp socket could not open. Please try again.");
    }

    if (this.sock.authState?.creds?.registered || this.sock.authState?.creds?.account) {
      throw new Error("WhatsApp session is already paired/connected");
    }

    const normalized = digits.length === 10 ? `${this.config.defaultCountryCode}${digits}` : digits;
    const rawCode = await this.sock.requestPairingCode(normalized);
    const formattedCode = rawCode.length === 8 ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}` : rawCode;
    this.#setState({ status: "pairing_code_ready", pairingCode: formattedCode, lastError: null });
    return { code: formattedCode, rawCode, phone: normalized };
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

  async logout({ autoGenerateQr = true } = {}) {
    this.manualDisconnect = true;
    clearTimeout(this.reconnectTimer);

    if (this.sock) {
      const oldSock = this.sock;
      this.sock = null;
      if (oldSock.authState?.creds?.registered || oldSock.authState?.creds?.account) {
        try {
          await oldSock.logout();
        } catch {
          // Socket may already be closed
        }
      }
      try {
        oldSock.end?.(undefined);
      } catch {
        // Ignore
      }
    }

    fs.rmSync(this.config.authDir, { recursive: true, force: true });
    this.reconnectAttempt = 0;
    this.logoutResetCount = 0;
    this.manualDisconnect = false;

    this.#setState({
      status: this.config.dryRun ? "dry_run" : "logged_out",
      qr: null,
      qrDataUrl: null,
      pairingCode: null,
      user: null,
      lastError: autoGenerateQr && !this.config.dryRun
        ? "Logged out. Generating a new QR code for the next user..."
        : null
    });

    if (autoGenerateQr && !this.config.dryRun) {
      await this.connect();
      try {
        await this.#waitUntilPairReady(10000);
      } catch {
        // Socket may still be connecting; SSE will deliver QR as soon as it arrives
      }
    }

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
