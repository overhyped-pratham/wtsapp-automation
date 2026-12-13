import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { AutomationDatabase } from "./db/database.js";
import { CampaignRunner } from "./services/campaignRunner.js";
import { PosterStore } from "./services/posterStore.js";
import { BaileysWhatsAppClient } from "./whatsapp/baileysClient.js";

async function main() {
  const config = loadConfig();
  const db = new AutomationDatabase(config.dbPath, config.defaultCountryCode);
  db.recoverInterruptedCampaigns();

  const posterStore = new PosterStore(config, db);
  const whatsapp = new BaileysWhatsAppClient(config);
  const campaignRunner = new CampaignRunner({ config, db, whatsapp, posterStore });

  const app = createApp({ config, db, whatsapp, campaignRunner, posterStore });
  const addr = await app.listen(config.port, config.host);

  console.log(`A1 City Mart WhatsApp Automation Backend running at http://${addr.address}:${addr.port}`);
  console.log(`Mode: ${config.dryRun ? "DRY-RUN (simulation)" : "LIVE (@whiskeysockets/baileys)"}`);

  // Attempt automatic Baileys socket init if existing credentials exist or ready to emit QR
  whatsapp.connect().catch((err) => {
    console.warn(`[WhatsApp] Auto-connect deferred: ${err.message}`);
  });

  const shutdown = async () => {
    console.log("\nShutting down gracefully...");
    if (campaignRunner.isRunning()) {
      await campaignRunner.pauseCampaign(campaignRunner.getActiveCampaignId()).catch(() => {});
    }
    await whatsapp.shutdown().catch(() => {});
    await app.close().catch(() => {});
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
