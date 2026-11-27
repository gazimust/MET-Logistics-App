import { query, newId } from "./db.js";
import { findDriverForVehicleOnDate, findVehicleByReg } from "./matching.js";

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

/**
 * Turn an extraction result into a stored record, matching the driver by
 * vehicle + incident date. Returns { entity, record, match }.
 */
export async function ingestExtraction(ex, meta = {}) {
  const type = (ex.document_type || "other").toLowerCase();
  const reg = ex.vehicle_registration || null;
  const match = reg ? await findDriverForVehicleOnDate(reg, ex.incident_date) : null;
  const vehicle = reg ? await findVehicleByReg(reg) : null;

  if (type === "pcn") {
    const record = await save("TrafficViolation", {
      pcn_number: ex.reference || null,
      fine_reference: ex.reference || null,
      vehicle_registration: reg,
      vehicle_id: vehicle?.id || null,
      contravention_date: ex.incident_date || null,
      contravention_time: ex.incident_time || null,
      issuing_authority: ex.issuing_authority || null,
      location: ex.location || null,
      violation_type: ex.description ? ex.description.slice(0, 120) : null,
      contravention_details: ex.description || null,
      fine_amount: ex.amount ?? null,
      currency: "GBP",
      source_type: meta.source || "email",
      source_file_uri: meta.source_file || null,
      driver_id: match?.driver_id || null,
      driver_name: match?.driver_name || null,
      status: match?.driver_id ? "assigned_to_driver" : "unmatched",
      match_basis: match?.match_basis || null,
      ingested_at: new Date().toISOString(),
    });
    return { entity: "TrafficViolation", record, match };
  }

  if (type === "insurance_claim") {
    const record = await save("InsuranceClaim", {
      claim_reference: ex.reference || null,
      vehicle_registration: reg,
      vehicle_id: vehicle?.id || null,
      incident_date: ex.incident_date || null,
      incident_time: ex.incident_time || null,
      location: ex.location || null,
      description: ex.description || null,
      third_party: ex.third_party || null,
      amount: ex.amount ?? null,
      insurer: ex.issuing_authority || null,
      driver_id: match?.driver_id || null,
      driver_name: match?.driver_name || null,
      match_basis: match?.match_basis || null,
      status: "open",
      source: meta.source || "email",
      source_subject: meta.subject || null,
      source_from: meta.from || null,
      received_at: meta.received_at || new Date().toISOString(),
      ingested_at: new Date().toISOString(),
    });
    return { entity: "InsuranceClaim", record, match };
  }

  // Unclassified — park it so nothing is silently dropped.
  const record = await save("UnprocessedInbound", {
    document_type: type, confidence: ex.confidence ?? null,
    subject: meta.subject || null, from: meta.from || null,
    extracted: ex, source: meta.source || "email",
    received_at: meta.received_at || new Date().toISOString(),
  });
  return { entity: "UnprocessedInbound", record, match: null };
}
