import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

function parseIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(overrides = {}) {
  const dataDir = path.resolve(ROOT_DIR, overrides.dataDir || process.env.DATA_DIR || "data");
  return {
    rootDir: ROOT_DIR,
    host: overrides.host || process.env.HOST || "127.0.0.1",
    port: overrides.port ?? parseIntEnv("PORT", 3000),
    dataDir,
    dbPath: overrides.dbPath || path.join(dataDir, "automation.db"),
    authDir: overrides.authDir || path.join(dataDir, "auth_info_baileys"),
    posterDir: overrides.posterDir || path.join(dataDir, "posters"),
    defaultCountryCode: overrides.defaultCountryCode || process.env.DEFAULT_COUNTRY_CODE || "91",
    minDelayMs: overrides.minDelayMs ?? parseIntEnv("MIN_DELAY_MS", 4000),
    maxDelayMs: overrides.maxDelayMs ?? parseIntEnv("MAX_DELAY_MS", 9000),
    maxRetries: overrides.maxRetries ?? parseIntEnv("MAX_RETRIES", 2),
    verifyNumbersBeforeSend: overrides.verifyNumbersBeforeSend ?? (process.env.VERIFY_WHATSAPP_NUMBER !== "false"),
    dryRun: overrides.dryRun ?? (process.env.DRY_RUN === "true"),
    appPassword: overrides.appPassword ?? (process.env.APP_PASSWORD || ""),
    logLevel: overrides.logLevel || process.env.LOG_LEVEL || "info"
  };
}
