import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { query, newId } from "./db.js";
import { extractFromEmail } from "./extract.js";
import { ingestExtraction } from "./ingest.js";

const cfg = () => ({
  host: process.env.IMAP_HOST || "imap.gmail.com",
  port: parseInt(process.env.IMAP_PORT || "993", 10),
  secure: true,
  user: (process.env.IMAP_USER || "").trim(),
  // Gmail App Passwords are displayed as "xxxx xxxx xxxx xxxx"; the spaces are
  // presentational and must be removed before authenticating.
  pass: (process.env.IMAP_PASSWORD || "").replace(/\s+/g, ""),
});

export function emailConfigured() {
  const c = cfg();
  return !!(c.user && c.pass);
}

let lastPoll = null;
export function emailStatus() {
  return {
    configured: emailConfigured(),
    user: cfg().user ? cfg().user.replace(/(.{2}).*(@.*)/, "$1***$2") : null,
    host: cfg().host,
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
export async function pollInbox({ markSeen = true, limit = 25 } = {}) {
  if (!emailConfigured()) return { ok: false, error: "email not configured" };
  const c = cfg();
  const client = new ImapFlow({
    host: c.host, port: c.port, secure: c.secure,
    auth: { user: c.user, pass: c.pass }, logger: false,
  });
  const results = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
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
          results.push({ subject: parsed.subject, error: e.message });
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
  if (!emailConfigured()) return { ok: false, error: "email not configured" };
  const c = cfg();
  const client = new ImapFlow({ host: c.host, port: c.port, secure: c.secure, auth: { user: c.user, pass: c.pass }, logger: false });
  const out = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const status = await client.status("INBOX", { messages: true });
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

let pollTimer = null;
export function startPolling(intervalMs = 120000) {
  if (pollTimer || !emailConfigured()) return;
  const tick = () => pollInbox().catch((e) => console.error("[email poll]", e.message));
  pollTimer = setInterval(tick, intervalMs);
  setTimeout(tick, 5000); // first poll shortly after boot
  console.log(`[email] polling every ${Math.round(intervalMs / 1000)}s`);
}

/** Send a synthetic claim/PCN email to the connected inbox for live testing. */
export async function sendTestEmail({ type = "insurance_claim", registration, date, description, time, location, reference, amount } = {}) {
  if (!emailConfigured()) return { ok: false, error: "email not configured" };
  const c = cfg();
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: parseInt(process.env.SMTP_PORT || "465", 10),
    secure: (process.env.SMTP_SECURE || "true") === "true",
    auth: { user: process.env.SMTP_USER || c.user, pass: process.env.SMTP_PASS || c.pass },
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
