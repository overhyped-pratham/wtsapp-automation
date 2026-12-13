import fs from "node:fs";
import path from "node:path";

const MIME_TO_EXT = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif"
};

export class PosterStore {
  constructor(config, db) {
    this.config = config;
    this.db = db;
    fs.mkdirSync(this.config.posterDir, { recursive: true });
  }

  saveFromDataUrl(dataUrl, originalName = "promotional-poster.jpg") {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(String(dataUrl || ""));
    if (!match) {
      throw new Error("Invalid image data URL");
    }

    const mimeType = match[1].toLowerCase();
    const buffer = Buffer.from(match[2], "base64");
    if (buffer.length === 0) {
      throw new Error("Poster image is empty");
    }
    if (buffer.length > 10 * 1024 * 1024) {
      throw new Error("Poster image exceeds 10 MB limit");
    }

    return this.saveBuffer(buffer, mimeType, originalName);
  }

  saveBuffer(buffer, mimeType = "image/jpeg", originalName = "promotional-poster.jpg") {
    const ext = MIME_TO_EXT[mimeType] || ".jpg";
    const safeBase = path.basename(originalName, path.extname(originalName)).replace(/[^a-zA-Z0-9_-]/g, "_") || "poster";
    const fileName = `${safeBase}-${Date.now()}${ext}`;
    const fullPath = path.join(this.config.posterDir, fileName);

    const previousPath = this.db.getSetting("poster_path");
    fs.writeFileSync(fullPath, buffer);

    this.db.setSetting("poster_path", fullPath);
    this.db.setSetting("poster_name", originalName);
    this.db.setSetting("poster_mime", mimeType);

    if (previousPath && previousPath !== fullPath && fs.existsSync(previousPath)) {
      try {
        fs.unlinkSync(previousPath);
      } catch {
        // Ignore cleanup failures
      }
    }

    return {
      posterPath: fullPath,
      posterName: originalName,
      posterMime: mimeType,
      sizeBytes: buffer.length
    };
  }

  getActivePoster() {
    const posterPath = this.db.getSetting("poster_path");
    if (!posterPath || !fs.existsSync(posterPath)) {
      return null;
    }

    return {
      posterPath,
      posterName: this.db.getSetting("poster_name") || path.basename(posterPath),
      posterMime: this.db.getSetting("poster_mime") || "image/jpeg",
      buffer: fs.readFileSync(posterPath)
    };
  }

  clear() {
    const posterPath = this.db.getSetting("poster_path");
    if (posterPath && fs.existsSync(posterPath)) {
      try {
        fs.unlinkSync(posterPath);
      } catch {
        // Ignore
      }
    }
    this.db.deleteSetting("poster_path");
    this.db.deleteSetting("poster_name");
    this.db.deleteSetting("poster_mime");
  }
}
