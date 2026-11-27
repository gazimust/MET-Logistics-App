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
let resolvedGeminiCandidates = [];

// Rank flash models: concrete highest-version first (a specific id like
// gemini-3.8-flash is usually less overloaded than the shared -latest alias),
// then the -latest alias, then anything else. Returns an ordered candidate list.
function rankGeminiModels(names) {
  const ver = (n) => { const m = n.match(/gemini-(\d+)\.(\d+)/); return m ? parseFloat(`${m[1]}.${m[2]}`) : 0; };
  const stable = (n) => (/-(exp|preview|thinking)/i.test(n) ? 0 : 1);
  const concrete = names.filter((n) => !/latest$/.test(n));
  const aliases = names.filter((n) => /latest$/.test(n));
  concrete.sort((a, b) => (ver(b) - ver(a)) || (stable(b) - stable(a)) || a.length - b.length);
  return [...concrete, ...aliases];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  resolvedGeminiCandidates = rankGeminiModels(names);
  resolvedGeminiModel = resolvedGeminiCandidates[0] || "gemini-flash-latest";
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
  await resolveGeminiModel(apiKey);
  // Candidate models to try in order (primary first, then fallbacks).
  const candidates = resolvedGeminiCandidates.length ? [...resolvedGeminiCandidates] : [resolvedGeminiModel || "gemini-flash-latest"];
  let lastErr = "";
  for (let ci = 0; ci < candidates.length; ci++) {
    let model = candidates[ci];
    for (let attempt = 0; attempt < 2; attempt++) {
      const resp = await geminiCall(apiKey, model, parts, maxTokens);
      if (resp.ok) {
        resolvedGeminiModel = model; // remember the working one
        const data = await resp.json();
        return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
      }
      const body = await resp.text();
      lastErr = `Gemini ${resp.status} (model ${model}): ${body.slice(0, 160)}`;
      // Quota exhausted: retrying or switching models does NOT help (quota is
      // per-project across models) and only wastes more. Fail fast and clearly.
      if (resp.status === 429 || /quota|exceeded|rate limit/i.test(body)) {
        const e = new Error("GEMINI_QUOTA: Google Gemini free-tier quota is exhausted. It resets daily. To avoid this, watch only a 'Claims' label (not the whole inbox), or switch to an Anthropic key (set LLM_PROVIDER=anthropic).");
        e.statusCode = 429; throw e;
      }
      if (resp.status === 404) {
        const suggested = (body.match(/models\/([a-z0-9.\-]+)/i) || [])[1];
        if (suggested && suggested !== model && !candidates.includes(suggested)) candidates.splice(ci + 1, 0, suggested);
        break; // move to next candidate
      }
      if (resp.status === 503 && attempt < 1) { await sleep(2000); continue; } // one backoff for transient overload
      break; // next candidate
    }
  }
  const e = new Error(lastErr || "Gemini request failed"); e.statusCode = 502; throw e;
}
