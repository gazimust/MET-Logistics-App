// AI extraction of insurance claims and PCNs from email content / attachments.
// Reads text + image + PDF attachments via the pluggable LLM provider
// (Anthropic or Gemini) in llm.js.

import { llmComplete } from "./llm.js";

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
Classify it as one of: "insurance_claim", "pcn", or "other".

Definitions — read carefully:
- "insurance_claim": a motor INSURANCE / ACCIDENT matter — a collision, crash, accident,
  third-party claim, vehicle damage, bodily injury, or correspondence from an insurer,
  claims handler, accident management company or solicitor. Keywords: claim, accident,
  collision, incident, third party, insurer, policy, damage, liability, write-off.
- "pcn": a PENALTY CHARGE NOTICE or traffic/parking FINE from a council, Transport for
  London, a private parking operator or an issuing authority. Keywords: Penalty Charge
  Notice, PCN, contravention, parking, bus lane, congestion charge, ULEZ, fixed penalty.
- "other": anything that is clearly neither.

A document that describes a crash/accident/damage or comes from an insurer is an
insurance_claim, NOT a pcn — even if it mentions a fee or amount. A document about a
parking/traffic contravention or fine from an authority is a pcn.

Extract the fields below from the email text AND any attached images or PDFs.
The vehicle registration is critical — look for a UK number plate anywhere (body, subject, attachment).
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
  const prompt = `${buildPrompt()}\n\n--- EMAIL SUBJECT ---\n${subject}\n\n--- EMAIL BODY ---\n${(text || "").slice(0, 20000)}`;
  const out = await llmComplete({ prompt, attachments, maxTokens: 1500 });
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
