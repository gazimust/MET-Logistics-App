import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initSchema } from "./db.js";
import { authRouter, optionalAuth, handleMe, handleUpdateMe } from "./auth.js";
import { entitiesRouter } from "./entities.js";
import { functionsRouter } from "./functions.js";
import { integrationsRouter, UPLOAD_DIR } from "./integrations.js";
import { opsRouter } from "./ops.js";
import { startPolling } from "./email.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = process.env.FRONTEND_DIR || path.join(__dirname, "..", "..", "frontend");
const app = express();

app.use(cors());
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

app.get("/healthz", (_req, res) => res.json({ ok: true }));

// All Base44 API calls are namespaced under /api/apps/:appId
const api = express.Router({ mergeParams: true });

// auth + user management (login, register, otp, reset, invite)
api.use("/", authRouter);

// User/me must be handled before the generic entity router
api.get("/entities/User/me", optionalAuth, handleMe);
api.put("/entities/User/me", optionalAuth, handleUpdateMe);

// generic entity CRUD / filter
api.use("/entities", entitiesRouter);

// custom server functions
api.use("/functions", functionsRouter);

// Core integrations (InvokeLLM, UploadFile, UploadPrivateFile)
api.use("/integration-endpoints", integrationsRouter);

app.use("/api/apps/:appId", api);

// Ops Automation panel API (insurance claims, PCNs, email ingestion, tests)
app.use("/api/ops", opsRouter);
// Ops panel static UI (clean add-on, served at /ops)
const OPS_DIR = path.join(__dirname, "..", "..", "frontend-ops");
app.use("/ops", express.static(OPS_DIR));
app.get("/ops/*", (_req, res) => res.sendFile(path.join(OPS_DIR, "index.html")));

// Public settings endpoint the frontend hits before auth
app.get("/api/apps/public/prod/public-settings/by-id/:appId", (req, res) => {
  res.json({ id: req.params.appId, public_settings: process.env.PUBLIC_SETTINGS || "public_without_login" });
});

// uploaded files
app.use("/uploads", express.static(UPLOAD_DIR));

// --- static frontend + SPA fallback ----------------------------------------
app.use(express.static(FRONTEND_DIR));
app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/") || req.path.startsWith("/uploads/")) return next();
  // Only serve the SPA shell for navigation requests; a missing asset (e.g. a
  // third-party /static/js/badge.js) must 404, not receive HTML that would then
  // fail to parse as JS/JSON.
  const looksLikeFile = /\.[a-z0-9]{1,8}$/i.test(req.path);
  const wantsHtml = (req.headers.accept || "").includes("text/html");
  if (looksLikeFile && !wantsHtml) return res.status(404).end();
  res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});

// error handler
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.statusCode || 500).json({ error: err.message || "internal error" });
});

const PORT = process.env.PORT || 8080;
initSchema()
  .then(() => app.listen(PORT, () => {
    console.log(`MET Logistics backend listening on :${PORT}`);
    // Start the inbox poller if email is configured (safe no-op otherwise).
    try { startPolling(parseInt(process.env.EMAIL_POLL_MS || "120000", 10)); } catch (e) { console.error("[email] start failed:", e.message); }
  }))
  .catch((e) => { console.error("Failed to init schema:", e); process.exit(1); });
