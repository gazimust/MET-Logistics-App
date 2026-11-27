import express from "express";
import multer from "multer";
import { query } from "./db.js";
import { requireAuth, optionalAuth } from "./auth.js";
import { emailStatus, pollInbox, sendTestEmail, emailConfigured, diagnoseRecent, getConfig, saveConfig, testConnection } from "./email.js";
import { extractFromEmail } from "./extract.js";
import { ingestExtraction } from "./ingest.js";
import { findDriverForVehicleOnDate } from "./matching.js";
import { llmInfo, listGeminiModels, resolveGeminiModel } from "./llm.js";

export const opsRouter = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

opsRouter.use(optionalAuth, requireAuth);

async function list(entity, { limit = 200 } = {}) {
  const { rows } = await query(
    `SELECT data FROM records WHERE entity=$1 ORDER BY (data->>'created_date') DESC NULLS LAST LIMIT $2`,
    [entity, limit]
  );
  return rows.map((r) => r.data);
}

// --- status ---------------------------------------------------------------
opsRouter.get("/status", async (_req, res, next) => {
  try {
    const [claims, pcns, unprocessed] = await Promise.all([
      query(`SELECT count(*)::int c FROM records WHERE entity='InsuranceClaim'`),
      query(`SELECT count(*)::int c FROM records WHERE entity='TrafficViolation'`),
      query(`SELECT count(*)::int c FROM records WHERE entity='UnprocessedInbound'`),
    ]);
    const llm = llmInfo();
    res.json({
      email: await emailStatus(),
      llm_configured: llm.configured,
      llm,
      counts: { insurance_claims: claims.rows[0].c, pcns: pcns.rows[0].c, unprocessed: unprocessed.rows[0].c },
    });
  } catch (e) { next(e); }
});

// --- lists ----------------------------------------------------------------
opsRouter.get("/claims", async (_req, res, next) => { try { res.json(await list("InsuranceClaim")); } catch (e) { next(e); } });
opsRouter.get("/pcns", async (_req, res, next) => { try { res.json(await list("TrafficViolation")); } catch (e) { next(e); } });
opsRouter.get("/unprocessed", async (_req, res, next) => { try { res.json(await list("UnprocessedInbound")); } catch (e) { next(e); } });

// --- poll the inbox now ----------------------------------------------------
opsRouter.post("/poll", async (_req, res, next) => {
  try { res.json(await pollInbox()); } catch (e) { next(e); }
});

// --- send a synthetic test email through the real inbox --------------------
opsRouter.post("/test-email", async (req, res, next) => {
  try {
    if (!emailConfigured()) return res.status(400).json({ ok: false, error: "Email not connected. Set IMAP_USER/IMAP_PASSWORD." });
    res.json(await sendTestEmail(req.body || {}));
  } catch (e) { next(e); }
});

// --- LLM diagnostics: which models does the key support? -------------------
opsRouter.get("/llm-models", async (_req, res, next) => {
  try {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.json({ provider: llmInfo().provider, note: "No GEMINI_API_KEY set." });
    const list = await listGeminiModels(key);
    let chosen = null; try { chosen = await resolveGeminiModel(key, { force: true }); } catch {}
    res.json({ provider: "gemini", chosen, ...list });
  } catch (e) { next(e); }
});

// --- email connection (link an inbox from the UI) --------------------------
opsRouter.get("/email-config", async (_req, res, next) => {
  try {
    const c = await getConfig();
    res.json({
      configured: !!(c.user && c.pass), source: c.source, provider: c.provider,
      user: c.user || "", has_password: !!c.pass, folder: c.folder || "INBOX",
      imap_host: c.host, imap_port: c.port, smtp_host: c.smtp_host, smtp_port: c.smtp_port,
    });
  } catch (e) { next(e); }
});
opsRouter.post("/email-config", async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.user) return res.status(400).json({ error: "Email address is required." });
    const saved = await saveConfig(b);
    res.json({ ok: true, configured: !!(saved.user && saved.pass), user: saved.user, provider: saved.provider });
  } catch (e) { next(e); }
});
opsRouter.post("/email-config/test", async (req, res, next) => {
  try { res.json(await testConnection(req.body && req.body.user ? req.body : undefined)); }
  catch (e) { next(e); }
});

// --- diagnose: classify recent inbox messages without storing anything ------
opsRouter.post("/diagnose", async (req, res, next) => {
  try {
    if (!emailConfigured()) return res.status(400).json({ ok: false, error: "Email not connected." });
    res.json(await diagnoseRecent({ limit: Math.min(parseInt(req.body?.limit || 10, 10), 25) }));
  } catch (e) { next(e); }
});

// --- run the pipeline on sample data WITHOUT email (instant test) ----------
opsRouter.post("/test-ingest", async (req, res, next) => {
  try {
    const b = req.body || {};
    const ex = {
      document_type: b.type || "insurance_claim",
      confidence: 1,
      reference: b.reference || (b.type === "pcn" ? "PCN-TEST-" : "CLM-TEST-") + Math.floor(Math.random() * 1e5),
      vehicle_registration: b.registration,
      incident_date: b.date,
      incident_time: b.time || null,
      location: b.location || null,
      description: b.description || "Test incident",
      amount: b.amount ?? null,
      issuing_authority: b.authority || null,
      third_party: b.third_party || null,
    };
    const result = await ingestExtraction(ex, { source: "manual_test" });
    res.json({ ok: true, ...result });
  } catch (e) { next(e); }
});

// --- manual scan: upload an image/PDF of a PCN or claim ---------------------
opsRouter.post("/scan", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: "no file" });
    const ex = await extractFromEmail({
      subject: req.body?.hint || "Scanned document",
      text: req.body?.note || "",
      attachments: [{ filename: req.file.originalname, contentType: req.file.mimetype, content: req.file.buffer }],
    });
    const result = await ingestExtraction(ex, { source: "scan", source_file: req.file.originalname });
    res.json({ ok: true, extracted: ex, ...result });
  } catch (e) { next(e); }
});

// --- re-run driver matching / manual reassignment --------------------------
opsRouter.post("/:entity/:id/match", async (req, res, next) => {
  try {
    const { entity, id } = req.params;
    if (!["InsuranceClaim", "TrafficViolation"].includes(entity)) return res.status(400).json({ error: "bad entity" });
    const { rows } = await query(`SELECT data FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
    if (!rows.length) return res.status(404).json({ error: "not found" });
    const rec = rows[0].data;
    const dateField = entity === "TrafficViolation" ? rec.contravention_date : rec.incident_date;
    const match = await findDriverForVehicleOnDate(rec.vehicle_registration, dateField);
    rec.driver_id = req.body?.driver_id ?? match?.driver_id ?? null;
    rec.driver_name = req.body?.driver_name ?? match?.driver_name ?? null;
    rec.match_basis = req.body?.driver_id ? "manual" : (match?.match_basis || null);
    rec.updated_date = new Date().toISOString();
    await query(`UPDATE records SET data=$3, updated_date=now() WHERE entity=$1 AND id=$2`, [entity, id, rec]);
    res.json({ ok: true, record: rec, match });
  } catch (e) { next(e); }
});

// --- update status (open/closed/etc.) --------------------------------------
opsRouter.post("/:entity/:id/status", async (req, res, next) => {
  try {
    const { entity, id } = req.params;
    const { rows } = await query(`SELECT data FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
    if (!rows.length) return res.status(404).json({ error: "not found" });
    const rec = rows[0].data; rec.status = req.body?.status || rec.status; rec.updated_date = new Date().toISOString();
    await query(`UPDATE records SET data=$3, updated_date=now() WHERE entity=$1 AND id=$2`, [entity, id, rec]);
    res.json({ ok: true, record: rec });
  } catch (e) { next(e); }
});
