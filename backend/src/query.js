// Minimal MongoDB-style query evaluator + sorting, applied in JS.
// Base44's entity `filter(q)` sends q as a JSON object; the SDK supports the
// common comparison/logical operators. Datasets here are small (<=1k rows per
// entity) so evaluating in memory is correct and fast enough.

function getPath(obj, path) {
  if (path in (obj || {})) return obj[path];
  // support dotted paths
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function matchOp(value, op, cond) {
  switch (op) {
    case "$eq": return deepEq(value, cond);
    case "$ne": return !deepEq(value, cond);
    case "$gt": return value != null && value > cond;
    case "$gte": return value != null && value >= cond;
    case "$lt": return value != null && value < cond;
    case "$lte": return value != null && value <= cond;
    case "$in": return Array.isArray(cond) && cond.some((c) => deepEq(value, c) || (Array.isArray(value) && value.some((v) => deepEq(v, c))));
    case "$nin": return Array.isArray(cond) && !cond.some((c) => deepEq(value, c));
    case "$exists": return (value !== undefined) === !!cond;
    case "$regex": {
      if (value == null) return false;
      const flags = typeof cond === "object" ? cond.$options || "" : "";
      const pattern = typeof cond === "object" ? cond.$regex : cond;
      try { return new RegExp(pattern, flags).test(String(value)); } catch { return false; }
    }
    case "$contains": return typeof value === "string" && value.toLowerCase().includes(String(cond).toLowerCase());
    default: return false;
  }
}

function deepEq(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== typeof b) return String(a) === String(b);
  if (typeof a === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

export function matches(doc, query) {
  if (!query || typeof query !== "object") return true;
  return Object.entries(query).every(([key, cond]) => {
    if (key === "$or") return Array.isArray(cond) && cond.some((q) => matches(doc, q));
    if (key === "$and") return Array.isArray(cond) && cond.every((q) => matches(doc, q));
    if (key === "$nor") return Array.isArray(cond) && !cond.some((q) => matches(doc, q));
    const value = getPath(doc, key);
    if (cond && typeof cond === "object" && !Array.isArray(cond) &&
        Object.keys(cond).some((k) => k.startsWith("$"))) {
      return Object.entries(cond).every(([op, c]) => matchOp(value, op, c));
    }
    return deepEq(value, cond);
  });
}

export function applySort(rows, sort) {
  if (!sort) return rows;
  const fields = String(sort).split(",").map((s) => s.trim()).filter(Boolean);
  return [...rows].sort((a, b) => {
    for (const f of fields) {
      const desc = f.startsWith("-");
      const key = desc ? f.slice(1) : f;
      const av = getPath(a, key), bv = getPath(b, key);
      if (av === bv) continue;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = av < bv ? -1 : 1;
      return desc ? -cmp : cmp;
    }
    return 0;
  });
}

export function applyFields(rows, fields) {
  if (!fields) return rows;
  const keys = Array.isArray(fields) ? fields : String(fields).split(",").map((s) => s.trim());
  return rows.map((r) => {
    const out = {};
    for (const k of keys) if (k in r) out[k] = r[k];
    if (!("id" in out) && "id" in r) out.id = r.id;
    return out;
  });
}
