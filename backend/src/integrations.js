import express from "express";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const integrationsRouter = express.Router({ mergeParams: true });

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

function publicBase(req) {
  return process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
}

// --- LLM --------------------------------------------------------------------
// Faithful to Base44's integrations.Core.InvokeLLM:
//   - no response_json_schema -> returns a plain string
//   - response_json_schema    -> returns the parsed JSON object (top-level fields)
async function invokeLLM({ prompt, response_json_schema, add_context_from_internet }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const base = process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  const model = process.env.LLM_MODEL || "claude-sonnet-4-5";
  if (!apiKey && base === "https://api.anthropic.com") {
    const err = new Error("ANTHROPIC_API_KEY not configured");
    err.statusCode = 503;
    throw err;
  }
  let sys = "You are a helpful assistant for a logistics operations app.";
  let userPrompt = prompt;
  if (response_json_schema) {
    sys += " Respond with ONLY valid JSON matching this JSON schema, no prose, no markdown fences:\n" +
      JSON.stringify(response_json_schema);
  }
  const resp = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey || "proxy",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model, max_tokens: 4096,
      system: sys,
      messages: [{ role: "user", content: userPrompt }],
    }),
  });
  if (!resp.ok) {
    const t = await resp.text();
    const err = new Error(`LLM error ${resp.status}: ${t.slice(0, 300)}`);
    err.statusCode = 502;
    throw err;
  }
  const data = await resp.json();
  const text = (data.content || []).map((c) => c.text || "").join("").trim();
  if (!response_json_schema) return text;
  const cleaned = text.replace(/^```(json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(cleaned); } catch { return { content: text }; }
}

integrationsRouter.post("/Core/InvokeLLM", express.json({ limit: "5mb" }), async (req, res, next) => {
  try { res.json(await invokeLLM(req.body || {})); }
  catch (e) { res.status(e.statusCode || 500).json({ error: e.message }); }
});

// --- File upload ------------------------------------------------------------
function storeFile(buf, originalname) {
  const ext = path.extname(originalname || "") || "";
  const name = crypto.randomBytes(16).toString("hex") + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return name;
}

integrationsRouter.post("/Core/UploadFile", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "no file" });
  const name = storeFile(req.file.buffer, req.file.originalname);
  res.json({ file_url: `${publicBase(req)}/uploads/${name}` });
});

// Private uploads are stored the same way here; access control would be added
// if this app needed signed URLs. Returns a stable URL under /uploads.
integrationsRouter.post("/Core/UploadPrivateFile", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "no file" });
  const name = storeFile(req.file.buffer, req.file.originalname);
  res.json({ file_url: `${publicBase(req)}/uploads/${name}` });
});

export { invokeLLM, UPLOAD_DIR };
