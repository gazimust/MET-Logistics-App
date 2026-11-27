import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { query, newId } from "./db.js";
import { extractFromEmail } from "./extract.js";
import { ingestExtraction } from "./ingest.js";
import { encrypt, decrypt } from "./secretbox.js";

// Email connection config. Preferred source is a DB-stored connection the user
// links through the UI (EmailConnection record "default"); falls back to env
// vars (IMAP_USER / IMAP_PASSWORD / ...). The App Password is stored encrypted.
const PROVIDERS = {
  gmail: { imap_host: "imap.gmail.com", imap_port: 993, smtp_host: "smtp.gmail.com", smtp_port: 465 },
  outlook: { imap_host: "outlook.office365.com", imap_port: 993, smtp_host: "smtp.office365.com", smtp_port: 587 },
  other: {},
};

let cachedCfg = null;

export async function getConfig() {
  const { rows } = await query(`SELECT data FROM records WHERE entity='EmailConnection' AND id='default'`);
  const stored = rows[0]?.data;
  if (stored && stored.user && stored.pass_enc) {
    const prov = PROVIDERS[stored.provider] || {};
    cachedCfg = {
      source: "ui",
      provider: stored.provider || "gmail",
      host: stored.imap_host || prov.imap_host || "imap.gmail.com",
      port: stored.imap_port || prov.imap_port || 993,
      secure: true,
      user: (stored.user || "").trim(),
      pass: (decrypt(stored.pass_enc) || "").replace(/\s+/g, ""),
      smtp_host: stored.smtp_host || prov.smtp_host || "smtp.gmail.com",
      smtp_port: stored.smtp_port || prov.smtp_port || 465,
      folder: stored.folder || "INBOX",
    };
    return cachedCfg;
  }
  // env fallback
  const envUser = (process.env.IMAP_USER || "").trim();
  const envPass = (process.env.IMAP_PASSWORD || "").replace(/\s+/g, "");
  cachedCfg = {
    source: "env",
    provider: "gmail",
    host: process.env.IMAP_HOST || "imap.gmail.com",
    port: parseInt(process.env.IMAP_PORT || "993", 10),
    secure: true,
    user: envUser,
    pass: envPass,
    smtp_host: process.env.SMTP_HOST || "smtp.gmail.com",
    smtp_port: parseInt(process.env.SMTP_PORT || "465", 10),
    folder: process.env.IMAP_FOLDER || "INBOX",
  };
  return cachedCfg;
}

/** Save an email connection from the UI (password encrypted at rest). */
export async function saveConfig({ provider = "gmail", user, password, imap_host, imap_port, smtp_host, smtp_port }) {
  const prov = PROVIDERS[provider] || {};
  const data = {
    id: "default", provider,
    user: (user || "").trim(),
    imap_host: imap_host || prov.imap_host || null,
    imap_port: imap_port || prov.imap_port || null,
    smtp_host: smtp_host || prov.smtp_host || null,
    smtp_port: smtp_port || prov.smtp_port || null,
    folder: (arguments[0].folder || "INBOX").trim() || "INBOX",
    updated_date: new Date().toISOString(),
  };
  if (password) data.pass_enc = encrypt(password.replace(/\s+/g, ""));
  else {
    const { rows } = await query(`SELECT data FROM records WHERE entity='EmailConnection' AND id='default'`);
    data.pass_enc = rows[0]?.data?.pass_enc || null; // keep existing password if not re-entered
  }
  await query(
    `INSERT INTO records (entity,id,data) VALUES ('EmailConnection','default',$1)
     ON CONFLICT (entity,id) DO UPDATE SET data=EXCLUDED.data, updated_date=now()`,
    [data]
  );
  cachedCfg = null;
  return getConfig();
}

export async function emailConfigured() {
  const c = await getConfig();
  return !!(c.user && c.pass);
}

let lastPoll = null;
export async function emailStatus() {
  const c = await getConfig();
  return {
    configured: !!(c.user && c.pass),
    source: c.source,
    provider: c.provider,
    user: c.user ? c.user.replace(/(.{2}).*(@.*)/, "$1***$2") : null,
    host: c.host,
    polling: !!pollTimer,
    last_poll: lastPoll,
  };
}

async function alreadyProcessed(messageId) {
  if (!messageId) return false;
  const { rows } = await query(`SELECT 1 FROM records WHERE entity='ProcessedEmail' AND id=$1`, [messageId]);
  return rows.length > 0;
}
async function markProcessed(messageId, info) {
  if (!messageId) return;
  await query(
    `INSERT INTO records (entity,id,data) VALUES ('ProcessedEmail',$1,$2) ON CONFLICT (entity,id) DO NOTHING`,
    [messageId, { messageId, ...info, processed_at: new Date().toISOString() }]
  );
}

/** Poll the inbox once; process unseen messages. Returns a summary. */
export async function pollInbox({ markSeen = true, limit = 15 } = {}) {
  const c = await getConfig();
  if (!c.user || !c.pass) return { ok: false, error: "email not configured" };
  const client = new ImapFlow({
    host: c.host, port: c.port, secure: c.secure,
    auth: { user: c.user, pass: c.pass }, logger: false,
  });
  const results = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock(c.folder || "INBOX");
    try {
      const unseen = await client.search({ seen: false }, { uid: true });
      const uids = (unseen || []).slice(-limit);
      for (const uid of uids) {
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const parsed = await simpleParser(msg.source);
        const messageId = parsed.messageId || `uid-${uid}`;
        if (await alreadyProcessed(messageId)) continue;
        try {
          const ex = await extractFromEmail({
            subject: parsed.subject || "",
            text: parsed.text || parsed.html || "",
            attachments: (parsed.attachments || []).map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
          });
          const { entity, record, match } = await ingestExtraction(ex, {
            source: "email", subject: parsed.subject, from: parsed.from?.text,
            received_at: parsed.date?.toISOString?.() || new Date().toISOString(),
          });
          await markProcessed(messageId, { entity, record_id: record.id, type: ex.document_type });
          results.push({ subject: parsed.subject, type: ex.document_type, entity, record_id: record.id, matched_driver: match?.driver_name || null });
          console.log(`[email] "${(parsed.subject || "").slice(0, 60)}" from=${parsed.from?.text || "?"} att=${(parsed.attachments || []).length} -> classified=${ex.document_type} conf=${ex.confidence} reg=${ex.vehicle_registration || "-"} date=${ex.incident_date || "-"} -> ${entity} driver=${match?.driver_name || "unmatched"}`);
          if (markSeen) await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
        } catch (e) {
          console.error(`[email] processing failed for "${(parsed.subject || "").slice(0, 60)}": ${e.message}`);
          // Quota exhausted: stop this poll entirely rather than hammering the
          // AI with the remaining messages (they'll be retried next cycle). Do
          // NOT mark handled, so a real claim isn't lost to a transient quota cap.
          if (e.statusCode === 429 || /GEMINI_QUOTA|quota/i.test(e.message)) {
            console.warn("[email] AI quota reached — stopping this poll; will resume next cycle.");
            results.push({ subject: parsed.subject, error: "AI quota reached — paused" });
            break;
          }
          // Record it once and mark handled so it isn't re-processed on every
          // poll (which would waste AI quota). It stays visible under "Needs review".
          await query(
            `INSERT INTO records (entity,id,data) VALUES ('UnprocessedInbound',$1,$2) ON CONFLICT (entity,id) DO NOTHING`,
            [messageId, { id: messageId, subject: parsed.subject, from: parsed.from?.text, document_type: "error", error: e.message, received_at: parsed.date?.toISOString?.() || new Date().toISOString() }]
          );
          await markProcessed(messageId, { entity: "UnprocessedInbound", error: e.message });
          results.push({ subject: parsed.subject, error: e.message });
          if (markSeen) await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e) {
    lastPoll = { at: new Date().toISOString(), error: e.message };
    return { ok: false, error: e.message };
  }
  lastPoll = { at: new Date().toISOString(), processed: results.length, results };
  return { ok: true, processed: results.length, results };
}

/** Classify the most recent messages WITHOUT creating records (diagnostics). */
export async function diagnoseRecent({ limit = 10 } = {}) {
  const c = await getConfig();
  if (!c.user || !c.pass) return { ok: false, error: "email not configured" };
  const client = new ImapFlow({ host: c.host, port: c.port, secure: c.secure, auth: { user: c.user, pass: c.pass }, logger: false });
  const out = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock(c.folder || "INBOX");
    try {
      const status = await client.status(c.folder || "INBOX", { messages: true });
      const total = status.messages || 0;
      if (total > 0) {
        const start = Math.max(1, total - limit + 1);
        for await (const msg of client.fetch(`${start}:*`, { source: true })) {
          if (!msg.source) continue;
          const parsed = await simpleParser(msg.source);
          try {
            const ex = await extractFromEmail({
              subject: parsed.subject || "", text: parsed.text || parsed.html || "",
              attachments: (parsed.attachments || []).map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
            });
            out.push({ subject: parsed.subject, from: parsed.from?.text, attachments: (parsed.attachments || []).length,
              classified: ex.document_type, confidence: ex.confidence, reference: ex.reference,
              vehicle_registration: ex.vehicle_registration, incident_date: ex.incident_date });
          } catch (e) {
            out.push({ subject: parsed.subject, from: parsed.from?.text, error: e.message });
          }
        }
      }
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { return { ok: false, error: e.message }; }
  return { ok: true, messages: out.reverse() };
}

/** Test an IMAP connection — either a just-entered config or the stored one. */
export async function testConnection(override) {
  let c;
  if (override && override.user && override.password) {
    const prov = PROVIDERS[override.provider] || {};
    c = { host: override.imap_host || prov.imap_host || "imap.gmail.com", port: override.imap_port || prov.imap_port || 993,
          secure: true, user: override.user.trim(), pass: override.password.replace(/\s+/g, "") };
  } else {
    c = await getConfig();
  }
  if (!c.user || !c.pass) return { ok: false, error: "No email/password provided." };
  const folder = (override && override.folder) || c.folder || "INBOX";
  const client = new ImapFlow({ host: c.host, port: c.port, secure: true, auth: { user: c.user, pass: c.pass }, logger: false });
  try {
    await client.connect();
    // Open the folder the same way the poller does (status() is unreliable on
    // some Gmail setups and surfaces as a generic "Command failed").
    let count = null;
    const lock = await client.getMailboxLock(folder);
    try { count = client.mailbox && client.mailbox.exists != null ? client.mailbox.exists : null; }
    finally { lock.release(); }
    await client.logout();
    return { ok: true, inbox_messages: count, user: c.user, folder };
  } catch (e) {
    try { await client.logout(); } catch {}
    return { ok: false, error: friendlyImapError(e.message) };
  }
}

function friendlyImapError(msg) {
  const m = (msg || "").toLowerCase();
  if (m.includes("invalid credentials") || m.includes("authenticationfailed") || m.includes("auth") || m.includes("[authenticationfailed]"))
    return "Login failed — check the email address and that you used a Gmail App Password (not your normal password), with 2-Step Verification on.";
  if (m.includes("nonexistent") || m.includes("does not exist") || m.includes("unknown mailbox") || m.includes("[nonexistent]"))
    return "That folder/label was not found on the account — check the Folder/label value (use INBOX, or an exact Gmail label name).";
  if (m.includes("enotfound") || m.includes("timeout") || m.includes("econn") || m.includes("getaddrinfo"))
    return "Could not reach the mail server — check the provider/host settings.";
  if (m.includes("command failed"))
    return "The mail server rejected the request — usually a wrong App Password or the label name. Re-enter the App Password (16 chars) and check the folder/label.";
  return msg || "Connection failed.";
}

let pollTimer = null;
export async function startPolling(intervalMs = 120000) {
  if (pollTimer) return;
  const tick = () => pollInbox().catch((e) => console.error("[email poll]", e.message));
  pollTimer = setInterval(tick, intervalMs);
  setTimeout(tick, 5000); // first poll shortly after boot (no-op until configured)
  console.log(`[email] poller running every ${Math.round(intervalMs / 1000)}s (processes mail once a connection is linked)`);
}

/** Send a synthetic claim/PCN email to the connected inbox for live testing. */
export async function sendTestEmail({ type = "insurance_claim", registration, date, description, time, location, reference, amount } = {}) {
  const c = await getConfig();
  if (!c.user || !c.pass) return { ok: false, error: "email not configured" };
  const transporter = nodemailer.createTransport({
    host: c.smtp_host || "smtp.gmail.com",
    port: c.smtp_port || 465,
    secure: (c.smtp_port || 465) === 465,
    auth: { user: c.user, pass: c.pass },
  });
  const isPcn = type === "pcn";
  const subject = isPcn
    ? `Penalty Charge Notice ${reference || "PCN" + Math.floor(Math.random() * 1e6)} - ${registration}`
    : `Motor Insurance Claim ${reference || "CLM" + Math.floor(Math.random() * 1e6)} - ${registration}`;
  const body = isPcn
    ? `Dear MET Logistics,\n\nA Penalty Charge Notice has been issued for one of your vehicles.\n\nPCN Reference: ${reference || "PCN" + Math.floor(Math.random() * 1e6)}\nVehicle Registration: ${registration}\nDate of Contravention: ${date}\nTime: ${time || "08:40"}\nLocation: ${location || "Bromley High Street"}\nContravention: ${description || "Parked in a restricted street during prescribed hours"}\nPenalty Amount: £${amount || 130}\n\nPlease assign and settle within 28 days.\n\nRegards,\nLeasing & Fleet Services`
    : `Dear MET Logistics,\n\nAn insurance claim has been registered against one of your fleet vehicles.\n\nClaim Reference: ${reference || "CLM" + Math.floor(Math.random() * 1e6)}\nVehicle Registration: ${registration}\nDate of Incident: ${date}\nTime: ${time || "14:15"}\nLocation: ${location || "A20 Sidcup Bypass"}\nDescription: ${description || "Third party reports a collision while changing lanes; damage to rear offside."}\nEstimated Value: £${amount || 2400}\n\nPlease respond with driver details.\n\nRegards,\nClaims Department`;
  await transporter.sendMail({ from: process.env.SMTP_FROM || c.user, to: c.user, subject, text: body });
  return { ok: true, sent_to: c.user, subject };
}
