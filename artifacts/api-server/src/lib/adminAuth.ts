import { createHmac } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export type AdminPayload = { id: number; nome: string; email: string; papel: string };

function adminSecret(): string {
  const secret = process.env["JWT_SECRET"]?.trim();
  if (!secret || secret.length < 32) throw new Error("JWT_SECRET (min. 32 chars) is required for admin tokens");
  return secret;
}

/** Comma-separated SUPER_ADMIN_EMAIL; when set, only these e-mails may use the Super Admin. */
export function superAdminEmails(): string[] {
  return (process.env["SUPER_ADMIN_EMAIL"] || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedAdminEmail(email: string | null | undefined): boolean {
  const allowed = superAdminEmails();
  if (!allowed.length) return true;
  return allowed.includes(String(email || "").trim().toLowerCase());
}

// Changes whenever the admin's password or e-mail changes, revoking older tokens.
function fingerprint(email: string, senhaHash: string): string {
  return createHmac("sha256", adminSecret())
    .update(`${String(email).trim().toLowerCase()}|${senhaHash}`)
    .digest("hex")
    .slice(0, 32);
}

export function signAdminToken(user: { id: number; nome: string; email: string; papel: string; senhaHash: string }): string {
  return jwt.sign(
    { id: user.id, nome: user.nome, email: user.email, papel: user.papel, fp: fingerprint(user.email, user.senhaHash) },
    adminSecret(),
    { expiresIn: "12h" },
  );
}

export async function verifyAdminRequest(req: Request): Promise<AdminPayload | null> {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  let payload: any;
  try {
    payload = jwt.verify(auth.slice(7), adminSecret());
  } catch {
    return null;
  }
  if (payload?.papel !== "admin" || !payload.id || !payload.fp) return null;
  const rows = (await db.execute(sql`
    SELECT id, nome, email, papel, ativo, senha_hash FROM usuarios WHERE id = ${Number(payload.id)} LIMIT 1
  `)).rows as any[];
  const u = rows[0];
  if (!u || u.papel !== "admin" || u.ativo === false) return null;
  if (!isAllowedAdminEmail(u.email)) return null;
  if (fingerprint(u.email, u.senha_hash) !== payload.fp) return null;
  return { id: u.id, nome: u.nome, email: u.email, papel: u.papel };
}

/** Express middleware. Sets req.adminUser (and req.admin). */
export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const admin = await verifyAdminRequest(req);
    if (!admin) { res.status(401).json({ error: "invalid_token" }); return; }
    (req as any).adminUser = admin;
    (req as any).admin = admin;
    next();
  } catch (err) {
    console.error("requireAdmin:", err);
    res.status(500).json({ error: "server_error" });
  }
}

/** Inline check: returns the admin id, or null after sending 401. */
export async function checkAdmin(req: Request, res: Response): Promise<number | null> {
  try {
    const admin = await verifyAdminRequest(req);
    if (!admin) { res.status(401).json({ error: "invalid_token" }); return null; }
    (req as any).adminUser = admin;
    return admin.id;
  } catch (err) {
    console.error("checkAdmin:", err);
    res.status(500).json({ error: "server_error" });
    return null;
  }
}

// ── Login brute-force protection (in memory, per IP) ──────────────────────────
// Keyed by IP so an attacker cannot lock the real admin out by spamming the e-mail.
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const fails = new Map<string, { count: number; until: number }>();

function keys(req: Request, email: string): string[] {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  return [`ip:${ip}`, `ip:${ip}|${String(email || "").trim().toLowerCase()}`];
}

/** Minutes left on the lock, or 0 if the login may proceed. */
export function loginLockedMinutes(req: Request, email: string): number {
  const now = Date.now();
  let max = 0;
  for (const k of keys(req, email)) {
    const f = fails.get(k);
    if (f && f.count >= MAX_FAILS && f.until > now) max = Math.max(max, f.until - now);
  }
  return max ? Math.ceil(max / 60000) : 0;
}

export function registerLoginFailure(req: Request, email: string): void {
  const now = Date.now();
  for (const k of keys(req, email)) {
    const f = fails.get(k);
    const count = f && f.until > now ? f.count + 1 : 1;
    fails.set(k, { count, until: now + LOCK_MS });
  }
}

export function clearLoginFailures(req: Request, email: string): void {
  for (const k of keys(req, email)) fails.delete(k);
}
