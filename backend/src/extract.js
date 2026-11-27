// AI extraction of insurance claims and PCNs from email content / attachments.
// Uses the Anthropic Messages API directly so it can read image + PDF
// attachments (multimodal), not just text.

const ANTHROPIC_BASE = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
const MODEL = process.env.LLM_MODEL || "claude-sonnet-4-5";

const SCHEMA = {
  document_type: "one of: insurance_claim, pcn, other",
  confidence: "0..1",
  reference: "claim/PCN/fine reference number if present, else null",
  vehicle_registration: "UK number plate of the vehicle involved, else null",
  incident_date: "date the incident/contravention happened, ISO yyyy-mm-dd if derivable, else null",
  incident_time: "time of day if present (HH:MM), else null",
  location: "where it happened, else null",
  description: "short description of what happened / the contravention",
  amount: "monetary amount (number) if present, else null",
  issuing_authority: "council/insurer/authority name if present, else null",
  third_party: "other party involved (insurance only), else null",
};

function buildPrompt() {
  return `You are processing an email received by a UK logistics company (fleet of vans).
Decide whether it is a motor INSURANCE CLAIM, a PENALTY CHARGE NOTICE / traffic fine (PCN), or neither.
Extract the fields below from the email text AND any attached images or PDFs.
The vehicle registration is critical — look for a UK number plate anywhere (body, subject, or attachment).
Return ONLY a JSON object with exactly these keys (no prose, no markdown fence):
${JSON.stringify(SCHEMA, null, 2)}
If a field is unknown, use null. incident_date must be ISO yyyy-mm-dd if you can determine it.`;
}

/**
 * @param {object} input
 * @param {string} input.subject
 * @param {string} input.text  plain-text body
 * @param {Array<{filename,contentType,content:Buffer}>} input.attachments
 * @returns {Promise<object>} extracted fields (document_type, vehicle_registration, ...)
 */
export async function extractFromEmail({ subject = "", text = "", attachments = [] }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey && ANTHROPIC_BASE === "https://api.anthropic.com") {
    const e = new Error("ANTHROPIC_API_KEY not configured"); e.statusCode = 503; throw e;
  }
  const content = [
    { type: "text", text: `${buildPrompt()}\n\n--- EMAIL SUBJECT ---\n${subject}\n\n--- EMAIL BODY ---\n${(text || "").slice(0, 20000)}` },
  ];
  for (const att of attachments.slice(0, 5)) {
    const ct = (att.contentType || "").toLowerCase();
    const b64 = Buffer.isBuffer(att.content) ? att.content.toString("base64") : att.content;
    if (ct.startsWith("image/")) {
      content.push({ type: "image", source: { type: "base64", media_type: ct, data: b64 } });
    } else if (ct === "application/pdf" || (att.filename || "").toLowerCase().endsWith(".pdf")) {
      content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } });
    }
  }

  const resp = await fetch(`${ANTHROPIC_BASE}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey || "proxy",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 1500, messages: [{ role: "user", content }] }),
  });
  if (!resp.ok) {
    const t = await resp.text();
    const e = new Error(`extract LLM error ${resp.status}: ${t.slice(0, 200)}`); e.statusCode = 502; throw e;
  }
  const data = await resp.json();
  const out = (data.content || []).map((c) => c.text || "").join("").trim();
  const cleaned = out.replace(/^```(json)?/i, "").replace(/```$/, "").trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed.incident_date) parsed.incident_date = normaliseDate(parsed.incident_date);
    return parsed;
  } catch {
    return { document_type: "other", confidence: 0, _raw: out.slice(0, 500) };
  }
}

function normaliseDate(d) {
  // Accept dd/mm/yyyy or yyyy-mm-dd; return ISO yyyy-mm-dd.
  const s = String(d).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  const t = Date.parse(s);
  return isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}
