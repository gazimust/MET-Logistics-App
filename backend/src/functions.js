import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import { query, newId } from "./db.js";
import { matches } from "./query.js";
import { invokeLLM } from "./integrations.js";

export const functionsRouter = express.Router({ mergeParams: true });
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-secret-change-me";

// ---------------------------------------------------------------------------
// FIDELITY NOTE
// These functions ran server-side on Base44 and their source was never sent to
// the browser, so none of it could be recovered from the compiled bundle. The
// implementations below are reconstructed from each function's name, the
// arguments the frontend passes, and the shape of the stored data:
//   * AUTH + simple data functions  -> reconstructed faithfully.
//   * Report parsing / scoring / PDF / external-API functions -> NOT
//     recoverable; implemented as clearly-marked stubs that return a structured
//     "not implemented" result instead of crashing the UI. See STUBS below and
//     docs/FUNCTIONS.md for what each needs to be rebuilt properly.
// ---------------------------------------------------------------------------

// --- entity-store helpers ---------------------------------------------------
async function all(entity) {
  const { rows } = await query(`SELECT data FROM records WHERE entity=$1`, [entity]);
  return rows.map((r) => r.data);
}
async function find(entity, q) { return (await all(entity)).filter((r) => matches(r, q)); }
async function getOne(entity, id) {
  const { rows } = await query(`SELECT data FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
  return rows[0]?.data || null;
}
async function save(entity, doc) {
  const now = new Date().toISOString();
  doc.id = doc.id || newId();
  doc.created_date = doc.created_date || now;
  doc.updated_date = now;
  if (doc.is_sample === undefined) doc.is_sample = false;
  await query(
    `INSERT INTO records (entity,id,data,created_date,updated_date) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (entity,id) DO UPDATE SET data=EXCLUDED.data, updated_date=EXCLUDED.updated_date`,
    [entity, doc.id, doc, doc.created_date, doc.updated_date]
  );
  return doc;
}
async function userByEmail(email) {
  const { rows } = await query(`SELECT * FROM users WHERE lower(email)=lower($1)`, [email]);
  return rows[0] || null;
}
function session(userId) { return jwt.sign({ sub: userId, kind: "session" }, JWT_SECRET, { expiresIn: "1d" }); }
function readSession(token) { try { return jwt.verify(token, JWT_SECRET); } catch { return null; } }
function publicUser(u) {
  return u && { id: u.id, email: u.email, user_email: u.email, full_name: u.full_name, role: u.role, custom_role: u.custom_role, must_change_password: u.must_change_password };
}
// The functions axios client returns the FULL response, so callers read the
// HTTP body as `result.data`. We therefore return the payload FLAT as the body.
function ok(data) { return data; }
function httpErr(code, msg) { const e = new Error(msg); e.statusCode = code; return e; }

// --- email ------------------------------------------------------------------
function mailer() {
  if (!process.env.SMTP_HOST) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: parseInt(process.env.SMTP_PORT || "587", 10),
    secure: process.env.SMTP_SECURE === "true",
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}
async function sendEmail({ to, subject, html, from_name }) {
  const t = mailer();
  const from = `${from_name || "MET Logistics"} <${process.env.SMTP_FROM || process.env.SMTP_USER || "noreply@metlogistics.co.uk"}>`;
  if (!t) { console.log(`[email:not-configured] to=${to} subject="${subject}"`); return { delivered: false, reason: "SMTP not configured" }; }
  await t.sendMail({ from, to, subject, html });
  return { delivered: true };
}

// ===========================================================================
// AUTHENTICATION
// ===========================================================================
const handlers = {
  async businessUserLogin({ username, password }) {
    const u = await userByEmail(username);
    if (!u || u.is_active === false || !u.password_hash || !(await bcrypt.compare(password, u.password_hash))) {
      return ok({ success: false, error: "Invalid username or password" });
    }
    await query(`UPDATE users SET last_login=now() WHERE id=$1`, [u.id]);
    return ok({ success: true, user: publicUser(u), session_id: session(u.id), must_change_password: !!u.must_change_password });
  },

  async changeBusinessUserPassword({ current_password, new_password, session_id }) {
    const s = readSession(session_id);
    if (!s) throw httpErr(401, "invalid session");
    const { rows } = await query(`SELECT * FROM users WHERE id=$1`, [s.sub]);
    const u = rows[0];
    if (!u) throw httpErr(404, "user not found");
    if (u.password_hash && current_password != null && !(await bcrypt.compare(current_password, u.password_hash))) {
      return ok({ success: false, error: "Current password is incorrect" });
    }
    await query(`UPDATE users SET password_hash=$1, must_change_password=false, updated_date=now() WHERE id=$2`,
      [await bcrypt.hash(new_password, 10), u.id]);
    return ok({ success: true });
  },

  async resetBusinessUserPassword({ token, new_password }) {
    const { rows } = await query(`SELECT * FROM users WHERE reset_token=$1 AND (reset_token_expiry IS NULL OR reset_token_expiry > now())`, [token]);
    if (!rows.length) return ok({ success: false, error: "Invalid or expired reset link" });
    await query(`UPDATE users SET password_hash=$1, reset_token=null, reset_token_expiry=null, must_change_password=false WHERE id=$2`,
      [await bcrypt.hash(new_password, 10), rows[0].id]);
    return ok({ success: true });
  },

  async driverLogin({ username, password }) {
    const [cred] = await find("DriverCredential", { username });
    if (!cred || !cred.password_hash || !(await bcrypt.compare(password, cred.password_hash))) {
      return ok({ success: false, error: "Invalid username or password" });
    }
    const driver = await getOne("Driver", cred.driver_id);
    return ok({ success: true, driver, session_id: jwt.sign({ driver_id: cred.driver_id, kind: "driver" }, JWT_SECRET, { expiresIn: "1d" }), needs_onboarding: !!cred.needs_onboarding });
  },

  // ======================= DRIVER CREDENTIALS ==============================
  async createDriverCredential({ driver_id, username, password, needs_onboarding }) {
    const driver = await getOne("Driver", driver_id);
    if (!driver) throw httpErr(404, "driver not found");
    const hash = await bcrypt.hash(password, 10);
    const cred = await save("DriverCredential", { driver_id, username, password_hash: hash, needs_onboarding: !!needs_onboarding, is_active: true });
    return ok({ success: true, credential_id: cred.id, username });
  },
  async simpleResetPassword({ driver_id, new_password }) {
    const [cred] = await find("DriverCredential", { driver_id });
    if (cred) { cred.password_hash = await bcrypt.hash(new_password, 10); await save("DriverCredential", cred); }
    return ok({ success: true });
  },

  // ======================= DATA / PORTAL ===================================
  async getDriverPortalData({ session_id, driver_id }) {
    let did = driver_id;
    if (!did && session_id) { const s = readSession(session_id); did = s?.driver_id; }
    if (!did) throw httpErr(401, "driver session required");
    const driver = await getOne("Driver", did);
    if (!driver) throw httpErr(404, "driver not found");
    const [performance, payments, documents, training, coaching, rota] = await Promise.all([
      find("WeeklyPerformanceData", { driver_id: did }),
      find("Payment", { driver_id: did }),
      find("DriverDocument", { driver_id: did }),
      find("TrainingTracker", { driver_id: did }),
      find("DriverCoaching", { driver_id: did }),
      find("DriverRota", { driver_id: did }),
    ]);
    return ok({ driver, performance, payments, documents, training, coaching, rota });
  },
  async completeOnboarding({ driverId }) {
    const driver = await getOne("Driver", driverId);
    if (!driver) throw httpErr(404, "driver not found");
    driver.onboarding_status = "completed";
    driver.onboarding_stage = "completed";
    await save("Driver", driver);
    const [cred] = await find("DriverCredential", { driver_id: driverId });
    if (cred) { cred.needs_onboarding = false; await save("DriverCredential", cred); }
    return ok({ success: true, driver });
  },
  async submitTrainingRecord(rec) { const saved = await save("TrainingTracker", { ...rec, submitted_date: new Date().toISOString() }); return ok({ success: true, record: saved }); },
  async saveInspection({ vehicle_registration, image_urls, detections, ...rest }) {
    const saved = await save("Inspection", { vehicle_registration, image_urls, detections, ...rest, inspection_date: new Date().toISOString() });
    return ok({ success: true, inspection: saved });
  },
  async uploadDriverDocument(doc) { const saved = await save("DriverDocument", { ...doc, uploaded_date: new Date().toISOString() }); return ok({ success: true, document: saved }); },
  async uploadImages(body) { return ok({ success: true, image_urls: body?.image_urls || [] }); },

  // ======================= WEEKLY REPORTS (CRUD) ===========================
  async listWeeklyReports() {
    const reports = await all("WeeklyReport").catch(() => []);
    const weeks = [...new Set((await all("WeeklyPerformanceData")).map((r) => r.week).filter(Boolean))].sort().reverse();
    return ok({ reports, weeks });
  },
  async getWeeklyReport({ reportId }) { return ok(await getOne("WeeklyReport", reportId)); },
  async updateWeeklyReport({ reportId, ...patch }) {
    const r = await getOne("WeeklyReport", reportId); if (!r) throw httpErr(404, "report not found");
    return ok(await save("WeeklyReport", { ...r, ...patch }));
  },
  async deleteWeeklyReport({ reportId }) { await query(`DELETE FROM records WHERE entity='WeeklyReport' AND id=$1`, [reportId]); return ok({ success: true }); },

  async sendTransactionalEmail({ to, subject, html, from_name }) { return sendEmail({ to, subject, html, from_name }); },

  async sendMaintenanceNotifications({ notify_email }) {
    const soon = Date.now() + 30 * 864e5;
    const due = (await all("Vehicle")).filter((v) =>
      [v.mot_expiry_date, v.mot_due_date, v.service_due_date, v.next_service_date, v.tax_due_date]
        .filter(Boolean).some((d) => { const t = Date.parse(d); return !isNaN(t) && t <= soon; }));
    if (notify_email && due.length) {
      const rows = due.map((v) => `<li>${v.registration || v.vehicle_registration || v.id}</li>`).join("");
      await sendEmail({ to: notify_email, from_name: "MET Logistics", subject: `Maintenance due (${due.length})`, html: `<ul>${rows}</ul>` });
    }
    return { success: true, vehicles_due: due.length };
  },

  async autoMatchUnknownDrivers() {
    const byName = new Map();
    for (const d of await all("Driver")) if (d.full_name) byName.set(norm(d.full_name), d);
    let matched = 0;
    for (const entity of ["DriverDSCPerformance", "DriverDNRPerformance", "DriverDWCPerformance", "WeeklyPerformanceData"]) {
      for (const r of await all(entity)) {
        if (r.driver_id || !(r.driver_name || r.name)) continue;
        const d = byName.get(norm(r.driver_name || r.name));
        if (d) { r.driver_id = d.id; await save(entity, r); matched++; }
      }
    }
    return { success: true, matched };
  },

  // ======================= LLM-BACKED ======================================
  async generateDriverCoaching() {
    let created = 0;
    for (const d of (await all("Driver")).slice(0, 50)) {
      const perf = (await find("WeeklyPerformanceData", { driver_id: d.id })).slice(-4);
      if (!perf.length) continue;
      const r = await invokeLLM({ prompt: `Driver ${d.full_name} recent performance: ${JSON.stringify(perf)}. Write brief supportive coaching.`,
        response_json_schema: { type: "object", properties: { focus_area: { type: "string" }, coaching_message: { type: "string" }, priority: { type: "string" } } } }).catch(() => null);
      if (r) { await save("DriverCoaching", { driver_id: d.id, driver_name: d.full_name, ...r, generated_date: new Date().toISOString() }); created++; }
    }
    return { success: true, created };
  },
  async generateMaintenancePredictions() {
    let created = 0;
    for (const v of await all("Vehicle")) {
      const r = await invokeLLM({ prompt: `Vehicle ${JSON.stringify(v)}. Predict next maintenance need and due window.`,
        response_json_schema: { type: "object", properties: { predicted_issue: { type: "string" }, recommended_action: { type: "string" }, confidence: { type: "string" }, estimated_due_date: { type: "string" } } } }).catch(() => null);
      if (r) { await save("MaintenancePrediction", { vehicle_id: v.id, registration: v.registration || v.vehicle_registration, ...r, generated_date: new Date().toISOString() }); created++; }
    }
    return { success: true, created };
  },
  async generateMaintenanceSchedule() { return handlers.generateMaintenancePredictions(); },
  async processTrafficViolationsFromText({ pages, original_filename }) {
    const text = Array.isArray(pages) ? pages.join("\n\n") : String(pages || "");
    const r = await invokeLLM({ prompt: `Extract traffic/parking violations from "${original_filename || "upload"}":\n${text.slice(0, 20000)}`,
      response_json_schema: { type: "object", properties: { violations: { type: "array", items: { type: "object", properties: { vehicle_registration: { type: "string" }, violation_date: { type: "string" }, location: { type: "string" }, violation_type: { type: "string" }, amount: { type: "number" }, reference: { type: "string" } } } } } } });
    const violations = r?.violations || [];
    for (const v of violations) await save("TrafficViolation", { ...v, source_file: original_filename, imported_date: new Date().toISOString() });
    return { success: true, imported: violations.length, violations };
  },
  async processTrafficViolations(a) { return handlers.processTrafficViolationsFromText(a || {}); },
};

// ===========================================================================
// STUBS — server-side logic NOT recoverable from the bundle.
// Each returns a structured not-implemented result (and is logged) so the UI
// degrades gracefully instead of throwing. See docs/FUNCTIONS.md.
// ===========================================================================
const STUBS = {
  // Report ingestion: parse uploaded CSV/XLSX into performance records.
  processDSCReport: "Parse DSC report file into DriverDSCPerformance / DSCShipmentConcession records.",
  processDNRReport: "Parse DNR report file into DriverDNRPerformance / DNRConcession records.",
  processDWCReport: "Parse DWC report file into DriverDWCPerformance records.",
  processDWCDetailedReport: "Parse detailed DWC report file.",
  processWeeklyCsvs: "Ingest the weekly CSV bundle into WeeklyPerformanceData.",
  processWeeklyFiles: "Ingest weekly report files.",
  processRosterFile: "Parse roster/rota file into DriverRota records.",
  processDriverMappingFile: "Parse driver-mapping file into DriverMapping records.",
  testParseDSCConcessions: "Dry-run DSC concession parser.",
  // Scoring engine
  calculateDriverScores: "Compute per-driver DSC/DNR/DWC and combined scores (weighting unknown).",
  generateReport: "Build an aggregated weekly report record.",
  // PDF generation
  generateDriverScorecardPdf: "Render a driver scorecard PDF.",
  generateDSCScorecardPdf: "Render a DSC scorecard PDF.",
  generateDWCScorecardPdf: "Render a DWC scorecard PDF.",
  generateCombinedScorecardPdf: "Render a combined scorecard PDF.",
  // External APIs (need API keys + endpoints)
  motApi: "DVLA/DVSA MOT history lookup (external API + key).",
  geocodePostcodes: "Geocode postcodes (external geocoder + key).",
  optimizeRoute: "Route optimisation (external routing API + key).",
  sendMotReminders: "Scheduled MOT reminder emails.",
  scheduledMotReminders: "Cron entrypoint for MOT reminders.",
  // Computer-vision damage detection (external CV service)
  analyzeVehicleDamage: "Vehicle damage analysis (external CV service).",
  runDamageDetectionMonk: "Damage detection via Monk (external).",
  runDamageDetectionUltra: "Damage detection via Ultra (external).",
};
for (const [name, desc] of Object.entries(STUBS)) {
  if (handlers[name]) continue;
  handlers[name] = async () => {
    console.warn(`[stub] ${name} called — not recoverable from bundle: ${desc}`);
    return { success: false, not_implemented: true, function: name, needs: desc };
  };
}

functionsRouter.post("/:name", async (req, res) => {
  const { name } = req.params;
  const handler = handlers[name];
  if (!handler) return res.status(404).json({ error: `function '${name}' not found`, implemented: Object.keys(handlers) });
  try {
    const body = req.is("multipart/form-data") ? coerceMultipart(req.body) : req.body;
    res.json(await handler(body || {}));
  } catch (e) {
    console.error(`[function:${name}]`, e.message);
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

function coerceMultipart(body) {
  const out = {};
  for (const [k, v] of Object.entries(body || {})) { try { out[k] = JSON.parse(v); } catch { out[k] = v; } }
  return out;
}
function norm(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ""); }

export { handlers };
