import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { query, newId } from "./db.js";

const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-secret-change-me";
const TOKEN_TTL = "30d";

export function signToken(user) {
  return jwt.sign({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: TOKEN_TTL });
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, email: u.email, full_name: u.full_name, role: u.role,
    custom_role: u.custom_role, is_active: u.is_active,
    must_change_password: u.must_change_password, last_login: u.last_login,
    created_date: u.created_date, ...(u.extra || {}),
  };
}

async function findUserByEmail(email) {
  const { rows } = await query(`SELECT * FROM users WHERE lower(email)=lower($1)`, [email]);
  return rows[0] || null;
}
async function findUserById(id) {
  const { rows } = await query(`SELECT * FROM users WHERE id=$1`, [id]);
  return rows[0] || null;
}

function bearer(req) {
  const h = req.headers.authorization || "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
}

export async function optionalAuth(req, _res, next) {
  const token = bearer(req);
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      req.user = await findUserById(payload.sub);
    } catch { /* ignore invalid token; app is public-readable */ }
  }
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "authentication required" });
  next();
}

export const authRouter = express.Router({ mergeParams: true });

// POST /auth/login  { email, password } -> { access_token, user }
authRouter.post("/auth/login", async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const u = await findUserByEmail(email);
    if (!u || !u.is_active) return res.status(401).json({ error: "invalid credentials" });
    const ok = u.password_hash ? await bcrypt.compare(password, u.password_hash) : false;
    if (!ok) return res.status(401).json({ error: "invalid credentials" });
    await query(`UPDATE users SET last_login=now() WHERE id=$1`, [u.id]);
    res.json({ access_token: signToken(u), user: publicUser(u) });
  } catch (e) { next(e); }
});

// POST /auth/register
authRouter.post("/auth/register", async (req, res, next) => {
  try {
    const { email, password, full_name } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "email and password required" });
    if (await findUserByEmail(email)) return res.status(409).json({ error: "already registered" });
    const id = newId();
    const hash = await bcrypt.hash(password, 10);
    const role = (await query(`SELECT count(*)::int c FROM users`)).rows[0].c === 0 ? "admin" : "user";
    await query(
      `INSERT INTO users (id,email,full_name,password_hash,role) VALUES ($1,$2,$3,$4,$5)`,
      [id, email, full_name || null, hash, role]
    );
    const u = await findUserById(id);
    res.status(201).json({ access_token: signToken(u), user: publicUser(u) });
  } catch (e) { next(e); }
});

// GET /entities/User/me  (SDK auth.me) — mounted on the entities path too.
export async function handleMe(req, res) {
  if (!req.user) return res.status(401).json({ error: "not authenticated" });
  res.json(publicUser(req.user));
}
export async function handleUpdateMe(req, res, next) {
  try {
    if (!req.user) return res.status(401).json({ error: "not authenticated" });
    const allowed = ["full_name"];
    const sets = [], vals = [];
    for (const k of allowed) if (k in req.body) { sets.push(`${k}=$${sets.length + 1}`); vals.push(req.body[k]); }
    if (sets.length) { vals.push(req.user.id); await query(`UPDATE users SET ${sets.join(",")}, updated_date=now() WHERE id=$${vals.length}`, vals); }
    res.json(publicUser(await findUserById(req.user.id)));
  } catch (e) { next(e); }
}

// POST /auth/change-password { userId, currentPassword, newPassword }
authRouter.post("/auth/change-password", async (req, res, next) => {
  try {
    const { userId, currentPassword, newPassword } = req.body || {};
    const u = await findUserById(userId) || req.user;
    if (!u) return res.status(404).json({ error: "user not found" });
    if (u.password_hash && currentPassword != null) {
      const ok = await bcrypt.compare(currentPassword, u.password_hash);
      if (!ok) return res.status(401).json({ error: "current password incorrect" });
    }
    await query(`UPDATE users SET password_hash=$1, must_change_password=false, updated_date=now() WHERE id=$2`,
      [await bcrypt.hash(newPassword, 10), u.id]);
    res.json({ success: true });
  } catch (e) { next(e); }
});

// Password reset (token-based). Email delivery is handled by the functions layer.
authRouter.post("/auth/reset-password-request", async (req, res, next) => {
  try {
    const u = await findUserByEmail(req.body?.email || "");
    if (u) {
      const token = newId() + newId();
      await query(`UPDATE users SET reset_token=$1, reset_token_expiry=now()+interval '2 hours' WHERE id=$2`, [token, u.id]);
    }
    res.json({ success: true }); // do not leak whether the email exists
  } catch (e) { next(e); }
});
authRouter.post("/auth/reset-password", async (req, res, next) => {
  try {
    const { reset_token, new_password } = req.body || {};
    const { rows } = await query(`SELECT * FROM users WHERE reset_token=$1 AND reset_token_expiry > now()`, [reset_token]);
    if (!rows.length) return res.status(400).json({ error: "invalid or expired token" });
    await query(`UPDATE users SET password_hash=$1, reset_token=null, reset_token_expiry=null, must_change_password=false WHERE id=$2`,
      [await bcrypt.hash(new_password, 10), rows[0].id]);
    res.json({ success: true });
  } catch (e) { next(e); }
});

// OTP endpoints — this self-hosted build trusts email/password, so OTP is a no-op success.
authRouter.post("/auth/verify-otp", (_req, res) => res.json({ success: true }));
authRouter.post("/auth/resend-otp", (_req, res) => res.json({ success: true }));

// User invitation (admin)
authRouter.post("/users/invite-user", async (req, res, next) => {
  try {
    const { user_email, role } = req.body || {};
    if (!user_email) return res.status(400).json({ error: "user_email required" });
    let u = await findUserByEmail(user_email);
    if (!u) {
      const id = newId();
      await query(`INSERT INTO users (id,email,role,must_change_password) VALUES ($1,$2,$3,true)`,
        [id, user_email, role || "user"]);
      u = await findUserById(id);
    }
    res.json(publicUser(u));
  } catch (e) { next(e); }
});
