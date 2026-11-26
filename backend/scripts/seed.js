import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import { pool, query, initSchema, newId } from "../src/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(__dirname, "..", "data");

async function main() {
  await initSchema();

  // Only seed an empty database, unless FORCE_SEED=1. This makes the seed safe
  // to run on every deploy: once real data exists (and may have been edited in
  // the app), redeploys never overwrite it.
  const ifEmpty = process.argv.includes("--if-empty");
  const existing = (await query(`SELECT count(*)::int c FROM records`)).rows[0].c;
  if (ifEmpty && existing > 0 && process.env.FORCE_SEED !== "1") {
    console.log(`Database already has ${existing} records; skipping seed (pass FORCE_SEED=1 to override).`);
    await pool.end();
    return;
  }

  const files = fs.readdirSync(DATA).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
  let totalRecords = 0;

  for (const file of files) {
    const entity = path.basename(file, ".json");
    const rows = JSON.parse(fs.readFileSync(path.join(DATA, file), "utf8"));
    if (!Array.isArray(rows) || rows.length === 0) continue;

    for (const r of rows) {
      const doc = { ...r };
      // Scrub plaintext credentials out of the stored document; real auth lives
      // in the hashed `users` table (seeded below).
      if (entity === "BusinessUserCredential" || entity === "DriverCredential") {
        if (doc.password_hash && !isBcrypt(doc.password_hash)) doc.password_hash = "[migrated-to-users-table]";
        delete doc.reset_token;
      }
      const id = doc.id || newId();
      doc.id = id;
      await query(
        `INSERT INTO records (entity,id,data,created_date,updated_date)
         VALUES ($1,$2,$3, COALESCE($4::timestamptz, now()), COALESCE($5::timestamptz, now()))
         ON CONFLICT (entity,id) DO UPDATE SET data=EXCLUDED.data`,
        [entity, id, doc, doc.created_date || null, doc.updated_date || null]
      );
      totalRecords++;
    }
    console.log(`  seeded ${entity}: ${rows.length}`);
  }

  // Migrate login users from BusinessUserCredential (plaintext -> bcrypt).
  const bucFile = path.join(DATA, "BusinessUserCredential.json");
  let userCount = 0;
  if (fs.existsSync(bucFile)) {
    const creds = JSON.parse(fs.readFileSync(bucFile, "utf8"));
    for (const c of creds) {
      const email = (c.user_email || c.username || "").trim();
      if (!email) continue;
      const plaintext = c.password_hash;
      const hash = plaintext ? (isBcrypt(plaintext) ? plaintext : await bcrypt.hash(plaintext, 10)) : null;
      const role = (c.full_name || "").toLowerCase().includes("admin") || c.custom_role == null ? "admin" : "user";
      const exists = (await query(`SELECT id FROM users WHERE lower(email)=lower($1)`, [email])).rows[0];
      if (exists) continue;
      await query(
        `INSERT INTO users (id,email,full_name,password_hash,role,custom_role,is_active,must_change_password,last_login,created_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, COALESCE($10::timestamptz, now()))`,
        [c.id || newId(), email, c.full_name || null, hash, role, c.custom_role || null,
         c.is_active !== false, !!c.must_change_password, c.last_login || null, c.created_date || null]
      );
      userCount++;
    }
  }

  console.log(`\nSeed complete: ${totalRecords} records across ${files.length} entity files, ${userCount} login users migrated.`);
  await pool.end();
}

function isBcrypt(s) { return typeof s === "string" && /^\$2[aby]\$/.test(s); }

main().catch((e) => { console.error(e); process.exit(1); });
