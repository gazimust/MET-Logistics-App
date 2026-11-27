// Pluggable LLM provider: Anthropic (paid, no training on your data) or Google
// Gemini (has a free tier, but the free tier may use your data for training).
// Provider is chosen by LLM_PROVIDER, else auto: Gemini if GEMINI_API_KEY is
// set, otherwise Anthropic.

export function llmProvider() {
  const forced = (process.env.LLM_PROVIDER || "").toLowerCase();
  if (forced === "gemini" || forced === "anthropic") return forced;
  if (process.env.GEMINI_API_KEY) return "gemini";
  return "anthropic";
}

export function llmConfigured() {
  return llmProvider() === "gemini"
    ? !!process.env.GEMINI_API_KEY
    : !!process.env.ANTHROPIC_API_KEY || (process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_BASE_URL !== "https://api.anthropic.com");
}

export function llmInfo() {
  const p = llmProvider();
  return { provider: p, configured: llmConfigured(), model: p === "gemini" ? geminiModel() : anthropicModel() };
}

function anthropicModel() { return process.env.LLM_MODEL || "claude-sonnet-4-5"; }
function geminiModel() { return process.env.GEMINI_MODEL || "gemini-2.0-flash"; }

/**
 * Complete a prompt that may include image/PDF attachments.
 * @param {object} o
 * @param {string} o.prompt   full instruction text
 * @param {Array<{filename?,contentType?,content:Buffer|string}>} [o.attachments]
 * @param {number} [o.maxTokens]
 * @returns {Promise<string>} the model's text output
 */
export async function llmComplete({ prompt, attachments = [], maxTokens = 1500 }) {
  return llmProvider() === "gemini"
    ? geminiComplete({ prompt, attachments, maxTokens })
    : anthropicComplete({ prompt, attachments, maxTokens });
}

function b64(content) {
  return Buffer.isBuffer(content) ? content.toString("base64") : content;
}
function attMime(att) {
  const ct = (att.contentType || "").toLowerCase();
  if (ct.startsWith("image/")) return ct;
  if (ct === "application/pdf" || (att.filename || "").toLowerCase().endsWith(".pdf")) return "application/pdf";
  return null;
}

async function anthropicComplete({ prompt, attachments, maxTokens }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const base = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  if (!apiKey && base === "https://api.anthropic.com") { const e = new Error("ANTHROPIC_API_KEY not configured"); e.statusCode = 503; throw e; }
  const content = [{ type: "text", text: prompt }];
  for (const att of attachments.slice(0, 5)) {
    const mime = attMime(att); if (!mime) continue;
    if (mime === "application/pdf") content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(att.content) } });
    else content.push({ type: "image", source: { type: "base64", media_type: mime, data: b64(att.content) } });
  }
  const resp = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey || "proxy", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: anthropicModel(), max_tokens: maxTokens, messages: [{ role: "user", content }] }),
  });
  if (!resp.ok) { const t = await resp.text(); const e = new Error(`Anthropic ${resp.status}: ${t.slice(0, 200)}`); e.statusCode = 502; throw e; }
  const data = await resp.json();
  return (data.content || []).map((c) => c.text || "").join("").trim();
}

async function geminiComplete({ prompt, attachments, maxTokens }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) { const e = new Error("GEMINI_API_KEY not configured"); e.statusCode = 503; throw e; }
  const parts = [{ text: prompt }];
  for (const att of attachments.slice(0, 5)) {
    const mime = attMime(att); if (!mime) continue;
    parts.push({ inline_data: { mime_type: mime, data: b64(att.content) } });
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel()}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts }], generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2 } }),
  });
  if (!resp.ok) { const t = await resp.text(); const e = new Error(`Gemini ${resp.status}: ${t.slice(0, 200)}`); e.statusCode = 502; throw e; }
  const data = await resp.json();
  const cand = data.candidates?.[0];
  return (cand?.content?.parts || []).map((p) => p.text || "").join("").trim();
}
