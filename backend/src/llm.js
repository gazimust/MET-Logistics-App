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

let resolvedGeminiModel = null;

// Discover a model this API key can actually use (Google retires/renames model
// IDs). Prefer a current multimodal "flash" model. Cached after first success.
export async function resolveGeminiModel(apiKey, { force = false } = {}) {
  if (!force && resolvedGeminiModel) return resolvedGeminiModel;
  if (!force && process.env.GEMINI_MODEL) { resolvedGeminiModel = process.env.GEMINI_MODEL; return resolvedGeminiModel; }
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=200`);
  if (!r.ok) { const t = await r.text(); const e = new Error(`Gemini list-models ${r.status}: ${t.slice(0, 200)}`); e.statusCode = 502; throw e; }
  const d = await r.json();
  const names = (d.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => (m.name || "").replace(/^models\//, ""))
    .filter((n) => /flash/i.test(n) && !/(vision|embedding|aqa|live|tts|image)/i.test(n));
  // Prefer a "latest" alias; otherwise the highest version number, preferring
  // stable names over -exp/-preview. Google retires older ids over time.
  const latest = names.find((n) => /^gemini-flash-latest$/.test(n)) || names.find((n) => /flash-latest$/.test(n));
  const ver = (n) => { const m = n.match(/gemini-(\d+)\.(\d+)/); return m ? parseFloat(`${m[1]}.${m[2]}`) : 0; };
  const stable = (n) => (/-(exp|preview|thinking)/i.test(n) ? 0 : 1);
  const ranked = [...names].sort((a, b) => (ver(b) - ver(a)) || (stable(b) - stable(a)) || a.length - b.length);
  resolvedGeminiModel = latest || ranked[0] || "gemini-flash-latest";
  return resolvedGeminiModel;
}

export async function listGeminiModels(apiKey) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=200`);
  if (!r.ok) return { ok: false, status: r.status, error: (await r.text()).slice(0, 300) };
  const d = await r.json();
  return { ok: true, models: (d.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => (m.name || "").replace(/^models\//, "")) };
}

async function geminiCall(apiKey, model, parts, maxTokens) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts }], generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2 } }),
  });
}

async function geminiComplete({ prompt, attachments, maxTokens }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) { const e = new Error("GEMINI_API_KEY not configured"); e.statusCode = 503; throw e; }
  const parts = [{ text: prompt }];
  for (const att of attachments.slice(0, 5)) {
    const mime = attMime(att); if (!mime) continue;
    parts.push({ inline_data: { mime_type: mime, data: b64(att.content) } });
  }
  let model = await resolveGeminiModel(apiKey);
  let resp = await geminiCall(apiKey, model, parts, maxTokens);
  if (resp.status === 404) {
    // Model id stale. Google's error usually names the replacement explicitly
    // ("use models/gemini-X-flash"); honor that, else rediscover by version.
    const body = await resp.clone().text();
    const suggested = (body.match(/models\/([a-z0-9.\-]+)/i) || [])[1];
    const next = suggested && suggested !== model ? suggested : await resolveGeminiModel(apiKey, { force: true });
    console.warn(`[llm] Gemini model "${model}" 404; switching to "${next}"`);
    model = next;
    resp = await geminiCall(apiKey, model, parts, maxTokens);
    if (resp.ok) resolvedGeminiModel = model; // remember the working one
  }
  if (!resp.ok) { const t = await resp.text(); const e = new Error(`Gemini ${resp.status} (model ${model}): ${t.slice(0, 200)}`); e.statusCode = 502; throw e; }
  const data = await resp.json();
  const cand = data.candidates?.[0];
  return (cand?.content?.parts || []).map((p) => p.text || "").join("").trim();
}
