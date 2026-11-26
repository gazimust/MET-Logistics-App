#!/usr/bin/env python3
"""Infer per-entity field schemas from exported Base44 data."""
import json, os, glob

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "backend", "data")
OUT = os.path.join(HERE, "entities.json")

def jtype(v):
    if v is None: return "null"
    if isinstance(v, bool): return "boolean"
    if isinstance(v, int): return "integer"
    if isinstance(v, float): return "number"
    if isinstance(v, str): return "string"
    if isinstance(v, list): return "array"
    if isinstance(v, dict): return "object"
    return "unknown"

schemas = {}
for path in sorted(glob.glob(os.path.join(DATA, "*.json"))):
    name = os.path.splitext(os.path.basename(path))[0]
    if name.startswith("_"): continue
    rows = json.load(open(path))
    if not rows: continue
    fields = {}
    for r in rows:
        if not isinstance(r, dict): continue
        for k, v in r.items():
            f = fields.setdefault(k, {"types": set(), "nullable": False, "samples": set(), "present": 0})
            t = jtype(v)
            if t == "null": f["nullable"] = True
            else: f["types"].add(t)
            f["present"] += 1
            if t == "string" and len(f["samples"]) < 25 and v:
                f["samples"].add(v)
    total = len(rows)
    out_fields = {}
    for k, f in fields.items():
        types = sorted(f["types"]) or ["null"]
        entry = {"type": types[0] if len(types) == 1 else types,
                 "nullable": f["nullable"] or f["present"] < total,
                 "coverage": round(f["present"] / total, 3)}
        # treat small distinct string sets as enums
        if f["types"] == {"string"} and 1 < len(f["samples"]) <= 15:
            vals = sorted(f["samples"])
            if all(len(x) < 40 for x in vals):
                entry["enum_candidates"] = vals
        out_fields[k] = entry
    schemas[name] = {"record_count": total, "fields": out_fields}

json.dump(schemas, open(OUT, "w"), indent=2, default=str)
print(f"Inferred schemas for {len(schemas)} entities -> {OUT}")
for n, s in sorted(schemas.items()):
    print(f"  {n}: {len(s['fields'])} fields, {s['record_count']} rows")
