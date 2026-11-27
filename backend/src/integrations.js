import express from "express";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { llmComplete } from "./llm.js";

export const integrationsRouter = express.Router({ mergeParams: true });

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

function publicBase(req) {
  return process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
}

// --- LLM --------------------------------------------------------------------
// Faithful to Base44's integrations.Core.InvokeLLM, routed through the pluggable
// provider (Anthropic or Gemini):
//   - no response_json_schema -> returns a plain string
//   - response_json_schema    -> returns the parsed JSON object (top-level fields)
async function invokeLLM({ prompt, response_json_schema }) {
  let fullPrompt = "You are a helpful assistant for a logistics operations app.\n\n" + (prompt || "");
  if (response_json_schema) {
    fullPrompt += "\n\nRespond with ONLY valid JSON matching this JSON schema, no prose, no markdown fences:\n" +
      JSON.stringify(response_json_schema);
  }
  const text = await llmComplete({ prompt: fullPrompt, maxTokens: 4096 });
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
