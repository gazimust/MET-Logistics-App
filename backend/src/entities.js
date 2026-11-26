import express from "express";
import { query, newId } from "./db.js";
import { matches, applySort, applyFields } from "./query.js";
import { optionalAuth } from "./auth.js";

export const entitiesRouter = express.Router({ mergeParams: true });

// All entity documents are stored in the generic `records` table keyed by
// (entity, id). The JSON "data" blob holds the full Base44 document, including
// its own id/created_date/etc., which is what the frontend expects back.

async function loadAll(entity) {
  const { rows } = await query(
    `SELECT data FROM records WHERE entity = $1`, [entity]
  );
  return rows.map((r) => r.data);
}

function stamp(doc, req, { creating } = {}) {
  const now = new Date().toISOString();
  if (creating) {
    doc.id = doc.id || newId();
    doc.created_date = doc.created_date || now;
    doc.created_by = doc.created_by || req.user?.email || "anonymous";
    doc.created_by_id = doc.created_by_id || req.user?.id || "anonymous";
    if (doc.is_sample === undefined) doc.is_sample = false;
  }
  doc.updated_date = now;
  return doc;
}

async function upsert(entity, doc) {
  await query(
    `INSERT INTO records (entity, id, data, created_date, updated_date)
     VALUES ($1,$2,$3, COALESCE($4, now()), COALESCE($5, now()))
     ON CONFLICT (entity, id) DO UPDATE SET data = EXCLUDED.data, updated_date = EXCLUDED.updated_date`,
    [entity, doc.id, doc, doc.created_date || null, doc.updated_date || null]
  );
}

// User/me is handled by the auth router; everything else is a generic entity.
entitiesRouter.use(optionalAuth);

// LIST / FILTER  (GET /entities/:entity)
entitiesRouter.get("/:entity", async (req, res, next) => {
  try {
    const { entity } = req.params;
    const { q, sort, limit, skip, fields } = req.query;
    let rows = await loadAll(entity);
    if (q) {
      let parsed;
      try { parsed = JSON.parse(q); } catch { return res.status(400).json({ error: "invalid q" }); }
      rows = rows.filter((r) => matches(r, parsed));
    }
    rows = applySort(rows, sort);
    const s = skip ? parseInt(skip, 10) : 0;
    if (s) rows = rows.slice(s);
    if (limit) rows = rows.slice(0, parseInt(limit, 10));
    if (fields) rows = applyFields(rows, fields);
    res.json(rows);
  } catch (e) { next(e); }
});

// GET one
entitiesRouter.get("/:entity/:id", async (req, res, next) => {
  try {
    const { entity, id } = req.params;
    const { rows } = await query(`SELECT data FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
    if (!rows.length) return res.status(404).json({ error: "not found" });
    res.json(rows[0].data);
  } catch (e) { next(e); }
});

// CREATE
entitiesRouter.post("/:entity", async (req, res, next) => {
  try {
    const { entity } = req.params;
    const doc = stamp({ ...req.body }, req, { creating: true });
    await upsert(entity, doc);
    res.status(201).json(doc);
  } catch (e) { next(e); }
});

// BULK CREATE
entitiesRouter.post("/:entity/bulk", async (req, res, next) => {
  try {
    const { entity } = req.params;
    const items = Array.isArray(req.body) ? req.body : req.body?.items || [];
    const created = [];
    for (const item of items) {
      const doc = stamp({ ...item }, req, { creating: true });
      await upsert(entity, doc);
      created.push(doc);
    }
    res.status(201).json(created);
  } catch (e) { next(e); }
});

// UPDATE
entitiesRouter.put("/:entity/:id", async (req, res, next) => {
  try {
    const { entity, id } = req.params;
    const { rows } = await query(`SELECT data FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
    if (!rows.length) return res.status(404).json({ error: "not found" });
    const doc = stamp({ ...rows[0].data, ...req.body, id }, req);
    await upsert(entity, doc);
    res.json(doc);
  } catch (e) { next(e); }
});
entitiesRouter.patch("/:entity/:id", (req, res, next) => {
  req.method = "PUT";
  entitiesRouter.handle(req, res, next);
});

// DELETE one
entitiesRouter.delete("/:entity/:id", async (req, res, next) => {
  try {
    const { entity, id } = req.params;
    await query(`DELETE FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
    res.json({ success: true });
  } catch (e) { next(e); }
});

// DELETE many (body: array of ids or a query)
entitiesRouter.delete("/:entity", async (req, res, next) => {
  try {
    const { entity } = req.params;
    const body = req.body;
    if (Array.isArray(body)) {
      for (const id of body) await query(`DELETE FROM records WHERE entity=$1 AND id=$2`, [entity, id]);
    } else if (body && typeof body === "object") {
      const rows = (await loadAll(entity)).filter((r) => matches(r, body));
      for (const r of rows) await query(`DELETE FROM records WHERE entity=$1 AND id=$2`, [entity, r.id]);
    }
    res.json({ success: true });
  } catch (e) { next(e); }
});
