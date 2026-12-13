/**
 * Normalize a phone number into WhatsApp digits, E.164, and JID.
 * Handles 10-digit Indian numbers, leading 0s, and country-code prefixed numbers.
 */
export function normalizePhoneNumber(rawPhone, defaultCountryCode = "91") {
  const digitsOnly = String(rawPhone || "").replace(/\D/g, "");
  if (!digitsOnly) {
    return { valid: false, digits: "", e164: "", jid: "", reason: "Empty phone number" };
  }

  let normalized = digitsOnly;

  // Strip a single leading trunk 0 on local 11-digit numbers (e.g. 09826012345)
  if (normalized.length === 11 && normalized.startsWith("0")) {
    normalized = normalized.slice(1);
  }

  // Prepend default country code for standard 10-digit mobile numbers
  if (normalized.length === 10) {
    if (defaultCountryCode === "91" && !/^[6-9]\d{9}$/.test(normalized)) {
      return {
        valid: false,
        digits: normalized,
        e164: "",
        jid: "",
        reason: "Invalid 10-digit Indian mobile prefix"
      };
    }
    normalized = `${defaultCountryCode}${normalized}`;
  } else if (normalized.length < 11 || normalized.length > 15) {
    return {
      valid: false,
      digits: normalized,
      e164: "",
      jid: "",
      reason: `Invalid phone length (${normalized.length} digits)`
    };
  }

  return {
    valid: true,
    digits: normalized,
    e164: `+${normalized}`,
    jid: `${normalized}@s.whatsapp.net`,
    reason: null
  };
}

/**
 * Render message template with customer placeholders.
 */
export function renderMessageTemplate(template, customer = {}) {
  const source = String(template || "");
  const name = String(customer.name || "Customer").trim();
  const phone = String(customer.phone || "").trim();
  const remark = String(customer.remark || "").trim();

  return source
    .replace(/\[Customer Name\]/gi, name)
    .replace(/\{\{\s*name\s*\}\}/gi, name)
    .replace(/\{\{\s*phone\s*\}\}/gi, phone)
    .replace(/\{\{\s*remark\s*\}\}/gi, remark);
}
