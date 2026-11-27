import crypto from "node:crypto";

// AES-256-GCM encryption for secrets stored in the database (e.g. the email
// App Password). The key comes from ENCRYPTION_KEY, falling back to JWT_SECRET.
// Never store or log the plaintext.

function key() {
  const src = process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || "dev-insecure-secret-change-me";
  return crypto.createHash("sha256").update(src).digest(); // 32 bytes
}

export function encrypt(plain) {
  if (plain == null || plain === "") return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return "v1:" + Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decrypt(blob) {
  if (!blob || typeof blob !== "string" || !blob.startsWith("v1:")) return null;
  try {
    const raw = Buffer.from(blob.slice(3), "base64");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
