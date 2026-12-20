import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { creditWallet } from "../lib/wallet";
import { divisaoCarteira, divisaoServico, pctApp, taxaMercadoPagoPct } from "../lib/divisaoCarteira";
import { customerIdFromRequest } from "../lib/customerToken";
import { carteiraServicosAtiva, ensureViagemSchema, liberarTaxasReservadas, registrarTaxaCancelamento } from "../lib/viagemMulher";
import { broadcastToEmpresa } from "./pdv";
import { requireAdmin } from "../lib/adminAuth";

const router: IRouter = Router();
const BETA = { beta: true };
const METHODS = ["pix", "card", "wallet"] as const;
type Method = typeof METHODS[number];

function secretKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is required to store Mercado Pago credentials");
  return createHash("sha256").update(secret).digest();
}
export function encryptToken(value: string) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secretKey(), iv);
  return `${iv.toString("base64url")}.${Buffer.concat([cipher.update(value, "utf8"), cipher.final()]).toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}
export function decryptToken(value: string) {
  const [iv, encrypted, tag] = value.split(".");
  if (!iv || !encrypted || !tag) throw new Error("Invalid encrypted credential");
  const decipher = createDecipheriv("aes-256-gcm", secretKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
}
function customer(req: Request) {
  return customerIdFromRequest(req);
}
async function requireCustomer(req: Request, res: Response, next: NextFunction) {
  const id = customer(req);
  if (!id) { res.status(401).json({ error: "unauthorized" }); return; }
  const users = await db.execute(sql`SELECT id FROM usuarios WHERE id = ${id} AND papel = 'cliente' AND ativo = true LIMIT 1`);
  if (!users.rows[0]) { res.status(401).json({ error: "unauthorized" }); return; }
  (req as any).customerId = id; next();
}
async function requirePartner(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : "";
  let decoded = ""; try { decoded = Buffer.from(token, "base64").toString("utf8"); } catch {}
  const match = decoded.match(/^(\d+):(\d+):/);
  if (!match) { res.status(401).json({ error: "unauthorized" }); return; }
  const rows = await db.execute(sql`SELECT id, empresa_id FROM usuarios WHERE id = ${Number(match[1])} AND empresa_id = ${Number(match[2])} AND papel IN ('parceiro', 'admin') AND ativo = true LIMIT 1`);
  if (!rows.rows[0]) { res.status(403).json({ error: "forbidden" }); return; }
  (req as any).empresaId = Number(match[2]); next();
}
function missingCredentials(res: Response) { res.status(503).json({ error: "mercado_pago_not_configured", message: "Configure e ative as credenciais do Mercado Pago no Super Admin.", ...BETA }); }
class MercadoPagoApiError extends Error {
  constructor(public status: number, public providerCode?: string, public providerMessage?: string, public providerCauses?: string[]) {
    super(`Mercado Pago request failed (${status}${providerCode ? `: ${providerCode}` : ""})`);
  }
}
export function mercadoPagoFailure(error: unknown) {
  if (error instanceof MercadoPagoApiError) {
    return { provider: "mercado_pago", httpStatus: error.status, code: error.providerCode || "provider_error",
      message: error.providerMessage || null, causes: error.providerCauses ?? [] };
  }
  const code = error instanceof Error && /^[a-z0-9_]{3,80}$/.test(error.message) ? error.message : "server_error";
  return { provider: "gotaxi", httpStatus: null, code, message: null, causes: [] };
}
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{8,256}$/;

/** Customer profile sent to Mercado Pago's anti-fraud analysis (additional_info.payer). */
function antifraudPayer(metadata: Record<string, unknown>) {
  const text = (key: string) => typeof metadata[key] === "string" ? metadata[key] as string : undefined;
  const phone = text("payerPhone");
  return {
    first_name: text("payerFirstName"),
    last_name: text("payerLastName"),
    ...(phone ? { phone: { area_code: phone.slice(0, 2), number: phone.slice(2) } } : {}),
    registration_date: text("payerSince"),
  };
}

/** Item details sent to Mercado Pago's anti-fraud analysis. */
function serviceItem(module: string, referenceId: string, amountCents: number) {
  const isRide = module === "motorista";
  return {
    id: `${isRide ? "corrida" : "entrega"}-${referenceId}`,
    title: isRide ? "Corrida GoTaxi" : "Entrega GoTaxi",
    description: isRide ? `Corrida #${referenceId} no app GoTaxi` : `Entrega #${referenceId} no app GoTaxi`,
    category_id: "services",
    quantity: 1,
    unit_price: amountCents / 100,
  };
}

async function mp(path: string, token: string, options: RequestInit = {}) {
  const response = await fetch(`https://api.mercadopago.com${path}`, { ...options, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(options.headers || {}) } });
  const body: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    const causes = Array.isArray(body?.cause)
      ? body.cause.map((c: any) => `${c?.code ?? ""} ${c?.description ?? ""}`.trim().slice(0, 200)).filter(Boolean)
      : [];
    throw new MercadoPagoApiError(response.status, String(body?.code ?? body?.error ?? ""), String(body?.message ?? "").slice(0, 300), causes);
  }
  return body as any;
}
function publicApiBaseUrl() {
  const base = (process.env.PUBLIC_API_BASE_URL || "https://api.gotaxi.com.br").replace(/\/$/, "");
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) throw new Error("PUBLIC_API_BASE_URL must be an HTTPS public API URL");
  return base;
}
async function fees() {
  const rows = await db.execute(sql`SELECT method, percentage_basis_points FROM payment_fees`);
  return Object.fromEntries(METHODS.map(m => [m, Number((rows.rows as any[]).find(r => r.method === m)?.percentage_basis_points ?? 0)])) as Record<Method, number>;
}
async function globalMercadoPagoConfig() {
  const rows = await db.execute(sql`SELECT public_key, encrypted_access_token, environment, enabled FROM mercado_pago_config WHERE id = 1 LIMIT 1`);
  const config = rows.rows[0] as any;
  const environment = config?.environment === "sandbox" ? "sandbox" : "production";
  const environmentPublicKey = environment === "sandbox"
    ? String(process.env.MERCADO_PAGO_ORDERS_TEST_PUBLIC_KEY ?? process.env.MERCADO_PAGO_TEST_PUBLIC_KEY ?? "")
    : String(process.env.MERCADO_PAGO_PUBLIC_KEY ?? "");
  const environmentAccessToken = environment === "sandbox"
    ? String(process.env.MERCADO_PAGO_ORDERS_TEST_ACCESS_TOKEN ?? process.env.MERCADO_PAGO_TEST_ACCESS_TOKEN ?? "")
    : String(process.env.MERCADO_PAGO_ACCESS_TOKEN ?? "");
  return {
    publicKey: String(config?.public_key ?? environmentPublicKey),
    encryptedAccessToken: String(config?.encrypted_access_token ?? ""),
    enabled: !!config?.enabled,
    environment,
    environmentAccessToken,
  };
}
async function globalAccessToken() {
  const config = await globalMercadoPagoConfig();
  if (config.encryptedAccessToken) return decryptToken(config.encryptedAccessToken);
  return config.environmentAccessToken;
}
/** Webhook fallback: confirms pending Pix top-ups directly with Mercado Pago. */
async function reconcilePendingWalletTopups(customerId: number) {
  const rows = await db.execute(sql`SELECT id, gross_amount_cents, external_reference, provider_payment_id FROM payment_transactions
    WHERE customer_id = ${customerId} AND module = 'wallet_topup' AND status IN ('pending', 'processing')
      AND provider_payment_id IS NOT NULL AND created_at > NOW() - INTERVAL '2 days'
    ORDER BY id DESC LIMIT 3`);
  if (!rows.rows.length) return;
  const token = await globalAccessToken();
  if (!token) return;
  for (const row of rows.rows as any[]) {
    try {
      const payment = await mp(`/v1/payments/${encodeURIComponent(String(row.provider_payment_id))}`, token);
      const amountCents = Math.round(Number(payment.transaction_amount) * 100);
      if (String(payment.external_reference || "") !== row.external_reference || String(payment.currency_id) !== "BRL" ||
        amountCents !== Number(row.gross_amount_cents)) continue;
      const status = String(payment.status);
      if (!["approved", "rejected", "cancelled", "refunded"].includes(status)) continue;
      // The row lock keeps the webhook from changing the status meanwhile; if the
      // credit fails, the rollback leaves the top-up pending for the next check.
      await db.transaction(async tx => {
        const locked = await tx.execute(sql`SELECT id FROM payment_transactions
          WHERE id = ${row.id} AND status IN ('pending', 'processing') FOR UPDATE`);
        if (!locked.rows.length) return;
        if (status === "approved") {
          await creditWallet({ customerId, amountCents, transactionId: Number(row.id),
            idempotencyKey: `mp-topup:${row.id}`, description: "Recarga Pix Mercado Pago", tx });
        }
        await tx.execute(sql`UPDATE payment_transactions SET status = ${status}, updated_at = NOW() WHERE id = ${row.id}`);
      });
    } catch (error) {
      console.error("[wallet_topup] reconcile failed", { transactionId: row.id, failure: mercadoPagoFailure(error) });
    }
  }
}
async function invalidateSellerConnection(motoristaId: number, code: string) {
  await db.transaction(async tx => {
    await tx.execute(sql`UPDATE motorista_mercado_pago_connections SET status = 'invalid', invalidated_at = NOW(),
      last_error_code = ${code}, updated_at = NOW() WHERE motorista_id = ${motoristaId}`);
    await tx.execute(sql`UPDATE motoristas_app SET aceita_pagamento_app = false, atualizado_em = NOW() WHERE id = ${motoristaId}`);
  });
}
async function sellerAccessToken(motoristaId: number, expectedSellerUserId: string) {
  return db.transaction(async tx => {
    const rows = await tx.execute(sql`SELECT mercado_pago_user_id, encrypted_access_token, encrypted_refresh_token, expires_at, status
      FROM motorista_mercado_pago_connections WHERE motorista_id = ${motoristaId} FOR UPDATE`);
    const connection = rows.rows[0] as any;
    if (!connection || connection.status !== "active" || !connection.encrypted_access_token) throw new Error("seller_mercado_pago_connection_required");
    if (!expectedSellerUserId || String(connection.mercado_pago_user_id) !== expectedSellerUserId) throw new Error("seller_connection_changed");
    if (new Date(connection.expires_at).getTime() > Date.now() + 120_000) return decryptToken(connection.encrypted_access_token);
    if (!connection.encrypted_refresh_token || !process.env.MERCADO_PAGO_CLIENT_ID || !process.env.MERCADO_PAGO_CLIENT_SECRET) throw new Error("seller_mercado_pago_connection_expired");
    const body = new URLSearchParams({ grant_type: "refresh_token", client_id: process.env.MERCADO_PAGO_CLIENT_ID, client_secret: process.env.MERCADO_PAGO_CLIENT_SECRET, refresh_token: decryptToken(connection.encrypted_refresh_token) });
    const response = await fetch("https://api.mercadopago.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const refreshed: any = await response.json().catch(() => ({}));
    if (!response.ok || !refreshed.access_token) {
      const definitive = response.status === 401 || response.status === 403 || ["invalid_grant", "invalid_token", "unauthorized"].includes(String(refreshed.error));
      if (definitive) {
        await tx.execute(sql`UPDATE motorista_mercado_pago_connections SET status = 'invalid', invalidated_at = NOW(), last_error_code = ${String(refreshed.error || response.status)}, updated_at = NOW() WHERE motorista_id = ${motoristaId}`);
        await tx.execute(sql`UPDATE motoristas_app SET aceita_pagamento_app = false, atualizado_em = NOW() WHERE id = ${motoristaId}`);
      }
      throw new Error(definitive ? "seller_mercado_pago_refresh_invalid" : "seller_mercado_pago_refresh_unavailable");
    }
    await tx.execute(sql`UPDATE motorista_mercado_pago_connections SET encrypted_access_token = ${encryptToken(refreshed.access_token)},
      encrypted_refresh_token = ${refreshed.refresh_token ? encryptToken(refreshed.refresh_token) : connection.encrypted_refresh_token},
      expires_at = ${new Date(Date.now() + Math.max(60, Number(refreshed.expires_in || 0)) * 1000)}, last_refresh_at = NOW(), updated_at = NOW() WHERE motorista_id = ${motoristaId}`);
    if (refreshed.user_id !== undefined && String(refreshed.user_id) !== expectedSellerUserId) throw new Error("seller_connection_changed");
    return String(refreshed.access_token);
  });
}
async function assignedServiceSeller(module: "motorista" | "entrega", referenceId: string) {
  const result = module === "motorista"
    ? await db.execute(sql`SELECT motorista_id FROM corridas_solicitadas WHERE corrida_id = ${Number(referenceId)}
        AND status IN ('aceita','a_caminho','em_andamento','finalizando_pagamento','finalizada') ORDER BY id DESC LIMIT 1`)
    : await db.execute(sql`SELECT profissional_id AS motorista_id FROM entregas_solicitadas WHERE entrega_id = ${Number(referenceId)}
        AND status IN ('aceita','a_caminho','em_andamento','finalizando_pagamento','finalizada') ORDER BY id DESC LIMIT 1`);
  const id = Number((result.rows[0] as any)?.motorista_id);
  return Number.isInteger(id) && id > 0 ? id : null;
}
function globalCredentialsAvailable(config: Awaited<ReturnType<typeof globalMercadoPagoConfig>>) {
  return !!config.publicKey && (!!config.encryptedAccessToken || !!config.environmentAccessToken);
}
function globalCredentialEnvironmentMatches(config: Awaited<ReturnType<typeof globalMercadoPagoConfig>>) {
  return config.environment === "sandbox"
    ? config.publicKey.startsWith("TEST-")
    : config.publicKey.startsWith("APP_USR-");
}
function globalIntegrationConfigured(config: Awaited<ReturnType<typeof globalMercadoPagoConfig>>) {
  return config.enabled && globalCredentialsAvailable(config) && globalCredentialEnvironmentMatches(config);
}
async function resolveAmount(module: string, referenceId: string) {
  const maps: Record<string, { table: string; amount: string }> = {
    ecommerce: { table: "pedidos", amount: "total" }, food: { table: "pedidos_pdv", amount: "total" },
    motorista: { table: "corridas", amount: "valor" }, entrega: { table: "entregas", amount: "valor" },
    encomendas: { table: "encomendas", amount: "valor_frete" }, servicos: { table: "agendamentos", amount: "valor" },
    passagens: { table: "reservas", amount: "total" }, gotaxi_pro: { table: "pro_corridas", amount: "COALESCE(valor_final, valor_estimado)" },
  };
  const map = maps[module]; const id = Number(referenceId);
  if (!map || !Number.isInteger(id) || id <= 0) return null;
  // table and column are fixed allow-list values; all input values remain bound.
  const rows = await db.execute(sql.raw(`SELECT empresa_id, ${map.amount} AS amount FROM ${map.table} WHERE id = ${id} LIMIT 1`));
  const row = rows.rows[0] as any;
  const amount = Number(row?.amount);
  return row && Number.isFinite(amount) && amount > 0 ? { empresaId: Number(row.empresa_id), amountCents: Math.round(amount * 100) } : null;
}
async function ensureServicePaymentSchema() {
  await db.execute(sql`ALTER TABLE corridas ADD COLUMN IF NOT EXISTS customer_id INTEGER`);
  await db.execute(sql`ALTER TABLE entregas ADD COLUMN IF NOT EXISTS customer_id INTEGER`);
  await db.execute(sql`ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS encrypted_payment_token TEXT`);
  await db.execute(sql`ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS provider_order_id TEXT`);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_module_reference_idx ON payment_transactions (module, reference_id)`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS customer_mercado_pago_cards (
    id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL UNIQUE,
    mercado_pago_customer_id TEXT NOT NULL, mercado_pago_card_id TEXT NOT NULL,
    mercado_pago_payment_profile_id TEXT,
    last_four TEXT NOT NULL, payment_method TEXT NOT NULL, brand TEXT NOT NULL,
    payment_type TEXT NOT NULL DEFAULT 'credit_card',
    expiration_month INTEGER NOT NULL, expiration_year INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await db.execute(sql`ALTER TABLE customer_mercado_pago_cards ADD COLUMN IF NOT EXISTS mercado_pago_payment_profile_id TEXT`);
  await db.execute(sql`ALTER TABLE customer_mercado_pago_cards ALTER COLUMN mercado_pago_payment_profile_id DROP NOT NULL`);
  await db.execute(sql`ALTER TABLE customer_mercado_pago_cards ADD COLUMN IF NOT EXISTS payment_type TEXT NOT NULL DEFAULT 'credit_card'`);
  await db.execute(sql`CREATE TABLE IF NOT EXISTS service_payment_settlements (
    id SERIAL PRIMARY KEY, module TEXT NOT NULL, reference_id TEXT NOT NULL, transaction_id INTEGER,
    settled_at TIMESTAMP NOT NULL DEFAULT NOW(), UNIQUE(module, reference_id)
  )`);
}
function savedCardResponse(card: any) {
  return {
    cardId: String(card.mercado_pago_card_id),
    lastFour: String(card.last_four),
    paymentMethod: String(card.payment_method),
    brand: String(card.brand),
    expirationMonth: Number(card.expiration_month),
    expirationYear: Number(card.expiration_year),
  };
}
function automaticPaymentStatus(order: any) {
  const payment = order?.transactions?.payments?.[0] ?? {};
  const status = String(payment.status ?? order?.status ?? "").toLowerCase();
  if (["processed", "approved", "accredited"].includes(status)) return "approved";
  if (status === "refunded") return "refunded";
  if (["cancelled", "canceled"].includes(status)) return "cancelled";
  if (["rejected", "failed"].includes(status)) return "rejected";
  return "pending";
}
function providerCardMetadata(card: any) {
  const lastFour = String(card?.last_four_digits ?? "");
  const paymentMethod = String(card?.payment_method?.id ?? card?.payment_method_id ?? "");
  const paymentType = String(card?.payment_method?.payment_type_id ?? card?.payment_type_id ?? "credit_card");
  const brand = String(card?.payment_method?.name ?? card?.issuer?.name ?? paymentMethod);
  const expirationMonth = Number(card?.expiration_month);
  const expirationYear = Number(card?.expiration_year);
  if (!card?.id || !/^\d{4}$/.test(lastFour) || !paymentMethod || !brand ||
    !Number.isInteger(expirationMonth) || expirationMonth < 1 || expirationMonth > 12 ||
    !Number.isInteger(expirationYear) || expirationYear < 2000) {
    throw new Error("invalid_mercado_pago_card_response");
  }
  return { cardId: String(card.id), lastFour, paymentMethod, paymentType, brand, expirationMonth, expirationYear };
}
/** Financial earnings are committed once, only after an approved app charge (or explicit direct policy). */
export async function settleServiceEarning(module: "motorista" | "entrega", referenceId: string, transactionId: number | null) {
  await ensureServicePaymentSchema();
  await db.transaction(async tx => {
    const inserted = await tx.execute(sql`INSERT INTO service_payment_settlements (module, reference_id, transaction_id)
      VALUES (${module}, ${referenceId}, ${transactionId}) ON CONFLICT (module, reference_id) DO NOTHING RETURNING id`);
    if (!inserted.rows[0]) return;
    const source = module === "motorista"
      ? await tx.execute(sql`SELECT cs.motorista_id AS professional_id, cs.valor_estimado AS amount, ma.percentual_repasse
          FROM corridas_solicitadas cs JOIN motoristas_app ma ON ma.id = cs.motorista_id WHERE cs.corrida_id = ${Number(referenceId)} AND cs.status = 'finalizada' FOR UPDATE`)
      : await tx.execute(sql`SELECT es.profissional_id AS professional_id, es.valor_estimado AS amount, ma.percentual_repasse
          FROM entregas_solicitadas es JOIN motoristas_app ma ON ma.id = es.profissional_id WHERE es.entrega_id = ${Number(referenceId)} AND es.status = 'finalizada' FOR UPDATE`);
    const row = source.rows[0] as any;
    if (!row) throw new Error("service_professional_not_found");
    const amount = Number(row.amount) || 0;
    const transaction = transactionId ? await tx.execute(sql`SELECT payment_source, method, platform_fee_cents, metadata, gross_amount_cents FROM payment_transactions WHERE id = ${transactionId} FOR UPDATE`) : null;
    const transactionRow = transaction?.rows[0] as any;
    let feeCents = Number(transactionRow?.platform_fee_cents ?? 0);
    if (transactionRow?.payment_source === "wallet") {
      const split = divisaoCarteira(Number(transactionRow.gross_amount_cents), transactionRow?.metadata?.internalCommissionPercent ?? row.percentual_repasse);
      feeCents = split.feeCents;
      await tx.execute(sql`UPDATE payment_transactions SET platform_fee_cents = ${feeCents},
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ internalCommission: true, appFeeCents: split.appCents, mercadoPagoFeeCents: split.mercadoPagoCents, profissionalCents: split.profissionalCents })}::jsonb,
        updated_at = NOW() WHERE id = ${transactionId}`);
    }
    let mercadoPagoCents = 0;
    if (transactionRow?.payment_source === "mercado_pago") {
      // Pix: o split já enviou platform_fee_cents à GoTaxi. Cartão: cobrado na conta da GoTaxi, o motorista recebe o líquido no saldo.
      mercadoPagoCents = divisaoServico(Number(transactionRow.gross_amount_cents), "mercado_pago", 0, transactionRow.method).mercadoPagoCents;
      await tx.execute(sql`UPDATE payment_transactions SET
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ appFeeCents: feeCents, mercadoPagoFeeCents: mercadoPagoCents, profissionalCents: Number(transactionRow.gross_amount_cents) - feeCents - mercadoPagoCents })}::jsonb,
        updated_at = NOW() WHERE id = ${transactionId}`);
    }
    const net = amount - (feeCents + mercadoPagoCents) / 100;
    await tx.execute(sql`UPDATE motoristas_app SET total_corridas = COALESCE(total_corridas, 0) + 1,
      total_ganhos = COALESCE(total_ganhos, 0) + ${amount}, saldo = COALESCE(saldo, 0) + ${net}
      WHERE id = ${row.professional_id}`);
  });
}
const TERMINAL_STATUSES = new Set(["approved", "rejected", "cancelled", "refunded"]);
function paymentState(status: string, source: string) {
  if (source === "direto") return "direto";
  if (status === "approved") return "pago";
  if (status === "pending" || status === "processing") return "pendente";
  return "rejeitado";
}
function validWebhookSignature(req: Request, paymentId: string) {
  const secret = process.env.MERCADO_PAGO_WEBHOOK_SECRET;
  const signature = String(req.headers["x-signature"] ?? "");
  const requestId = String(req.headers["x-request-id"] ?? "");
  if (!secret || !signature || !requestId) return false;
  const values = Object.fromEntries(signature.split(",").map(x => x.trim().split("=")).filter(x => x.length === 2));
  if (!values.ts || !values.v1) return false;
  const manifest = `id:${paymentId};request-id:${requestId};ts:${values.ts};`;
  const expected = createHmac("sha256", secret).update(manifest).digest("hex");
  const actual = String(values.v1);
  return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}
function sanitizedPixData(value: any) {
  if (!value || typeof value !== "object") return null;
  const qrCode = typeof (value.qr_code ?? value.qrCode) === "string" ? (value.qr_code ?? value.qrCode) : null;
  const qrCodeBase64 = typeof (value.qr_code_base64 ?? value.qrCodeBase64) === "string" ? (value.qr_code_base64 ?? value.qrCodeBase64) : null;
  const rawTicketUrl = value.ticket_url ?? value.ticketUrl;
  const ticketUrl = typeof rawTicketUrl === "string" && /^https:\/\//i.test(rawTicketUrl) ? rawTicketUrl : null;
  return qrCode || qrCodeBase64 || ticketUrl ? { qrCode, qrCodeBase64, ticketUrl } : null;
}

/** Charge a staged service payment. The row lock plus provider idempotency key makes retries safe. */
export async function finalizeServicePayment(module: "motorista" | "entrega", referenceId: string, req: Request) {
  const locked = await db.transaction(async tx => {
    const found = await tx.execute(sql`SELECT * FROM payment_transactions
      WHERE module = ${module} AND reference_id = ${referenceId} FOR UPDATE`);
    if (found.rows.length > 1) throw new Error("ambiguous_existing_payment_intents");
    const row = found.rows[0] as any;
    if (!row) return null;
    if (!["pending", "processing"].includes(String(row.status))) return row;
    if (row.payment_source === "wallet") {
      await tx.execute(sql`INSERT INTO customer_wallet_accounts (customer_id, balance_cents) VALUES (${row.customer_id}, 0) ON CONFLICT (customer_id) DO NOTHING`);
      const accountRows = await tx.execute(sql`SELECT id, balance_cents FROM customer_wallet_accounts WHERE customer_id = ${row.customer_id} FOR UPDATE`);
      const account = accountRows.rows[0] as any;
      if (Number(account.balance_cents) < Number(row.gross_amount_cents)) {
        await tx.execute(sql`UPDATE payment_transactions SET status = 'rejected', updated_at = NOW() WHERE id = ${row.id}`);
        return { ...row, status: "rejected", failure: "insufficient_wallet_balance" };
      }
      const balance = Number(account.balance_cents) - Number(row.gross_amount_cents);
      await tx.execute(sql`UPDATE customer_wallet_accounts SET balance_cents = ${balance}, updated_at = NOW() WHERE id = ${account.id}`);
      await tx.execute(sql`INSERT INTO customer_wallet_ledger
        (wallet_account_id, customer_id, transaction_id, direction, amount_cents, balance_after_cents, idempotency_key, description)
        VALUES (${account.id}, ${row.customer_id}, ${row.id}, 'debit', ${row.gross_amount_cents}, ${balance}, ${`debit:finalize:${row.id}`}, 'Débito ao concluir serviço')
        ON CONFLICT (idempotency_key) DO NOTHING`);
      await tx.execute(sql`UPDATE payment_transactions SET status = 'approved', updated_at = NOW() WHERE id = ${row.id}`);
      return { ...row, status: "approved" };
    }
    await tx.execute(sql`UPDATE payment_transactions SET status = 'processing', updated_at = NOW() WHERE id = ${row.id}`);
    return { ...row, status: "processing" };
  });
  if (!locked || locked.payment_source !== "mercado_pago" || locked.status !== "processing") {
    return locked;
  }
  const sellerId = await assignedServiceSeller(module, referenceId);
  if (!sellerId) throw new Error("service_seller_not_assigned");
  const metadata = (locked.metadata || {}) as Record<string, unknown>;
  // Cartão salvo pertence ao customer da GoTaxi: cobra na conta da GoTaxi, sem split.
  const gotaxiCharge = locked.method === "card" &&
    (metadata.chargeAccount === "gotaxi" || (!locked.provider_payment_id && !locked.provider_order_id));
  const platformFeeCents = Number(metadata.marketplaceFeeCents);
  if (Number(metadata.motoristaId) !== sellerId || (!gotaxiCharge && (!String(metadata.sellerMercadoPagoUserId || "") ||
    !Number.isInteger(platformFeeCents) || platformFeeCents < 0 || platformFeeCents > Number(locked.gross_amount_cents)))) {
    await db.execute(sql`UPDATE payment_transactions SET status = 'pending',
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: mercadoPagoFailure(new Error("marketplace_commission_snapshot_required")) })}::jsonb,
      updated_at = NOW() WHERE id = ${locked.id} AND status = 'processing'`);
    throw new Error("marketplace_commission_snapshot_required");
  }
  let token: string;
  try {
    token = gotaxiCharge ? await globalAccessToken() : await sellerAccessToken(sellerId, String(metadata.sellerMercadoPagoUserId));
    if (!token) throw new Error("mercado_pago_not_configured");
  } catch (error) {
    await db.execute(sql`UPDATE payment_transactions SET status = 'pending',
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: mercadoPagoFailure(error) })}::jsonb,
      updated_at = NOW() WHERE id = ${locked.id} AND status = 'processing'`);
    throw error;
  }
  if (gotaxiCharge && metadata.chargeAccount !== "gotaxi") {
    await db.execute(sql`UPDATE payment_transactions SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"chargeAccount":"gotaxi"}'::jsonb
      WHERE id = ${locked.id}`);
  }
  if (locked.method === "card" && locked.provider_order_id) {
    try {
      const existing = await mp(`/v1/orders/${encodeURIComponent(String(locked.provider_order_id))}`, token);
      const reconciled = automaticPaymentStatus(existing);
      const providerPaymentId = String(existing?.transactions?.payments?.[0]?.id ?? "");
      await db.execute(sql`UPDATE payment_transactions SET provider_payment_id = ${providerPaymentId || null},
        encrypted_payment_token = NULL, status = ${reconciled}, updated_at = NOW() WHERE id = ${locked.id}`);
      return { ...locked, status: reconciled, provider_payment_id: providerPaymentId || null, provider_order_id: String(existing.id), pix: null };
    } catch (error) {
      await db.execute(sql`UPDATE payment_transactions SET status = 'pending', updated_at = NOW()
        WHERE id = ${locked.id} AND status = 'processing'`);
      throw error;
    }
  }
  if (locked.provider_payment_id) {
    const existing = await mp(`/v1/payments/${encodeURIComponent(String(locked.provider_payment_id))}`, token);
    const reconciled = existing.status === "approved" ? "approved" : existing.status === "rejected" ? "rejected" : "pending";
    await db.execute(sql`UPDATE payment_transactions SET status = ${reconciled},
      encrypted_payment_token = NULL, updated_at = NOW() WHERE id = ${locked.id}`);
    const pix = sanitizedPixData(existing.point_of_interaction?.transaction_data);
    if (pix && reconciled === "pending") await db.execute(sql`UPDATE payment_transactions SET metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ pix })}::jsonb WHERE id = ${locked.id}`);
    return { ...locked, status: reconciled, provider_payment_id: String(existing.id), pix: reconciled === "pending" ? pix : null };
  }
  const payload: Record<string, unknown> = {
    transaction_amount: Number(locked.gross_amount_cents) / 100,
    description: `Pagamento ${module} #${referenceId}`,
    external_reference: locked.external_reference,
    notification_url: `${publicApiBaseUrl()}/api/payments/webhook/mercado-pago`,
    metadata: { transaction_id: locked.id, motorista_id: sellerId },
    additional_info: { items: [serviceItem(module, referenceId, Number(locked.gross_amount_cents))] },
  };
  if (!gotaxiCharge) payload.application_fee = platformFeeCents / 100;
  try {
    if (locked.method === "pix") {
      payload.payment_method_id = "pix";
      payload.payer = { email: String(metadata.payerEmail || "customer@gotaxi.app") };
    } else if (locked.method === "card" && typeof locked.encrypted_payment_token === "string") {
      // The SDK/CardForm token is one-use. Never submit the platform's saved
      // customer/card identifiers to an OAuth seller account.
      payload.token = decryptToken(locked.encrypted_payment_token);
      payload.installments = 1;
      payload.additional_info = { ...(payload.additional_info as object), payer: antifraudPayer(metadata) };
      payload.payer = gotaxiCharge && typeof metadata.mercadoPagoCustomerId === "string"
        ? { type: "customer", id: metadata.mercadoPagoCustomerId, email: String(metadata.payerEmail || "customer@gotaxi.app") }
        : { email: String(metadata.payerEmail || "customer@gotaxi.app") };
    } else if (locked.method === "card" && typeof metadata.mercadoPagoCustomerId === "string" &&
      typeof metadata.mercadoPagoCardId === "string" && typeof locked.encrypted_payment_token === "string") {
      const amount = (Number(locked.gross_amount_cents) / 100).toFixed(2);
      const order = await mp("/v1/orders", token, {
        method: "POST",
        headers: { "X-Idempotency-Key": locked.idempotency_key },
        body: JSON.stringify({
          type: "online",
          processing_mode: "automatic",
          capture_mode: "automatic",
          total_amount: amount,
          external_reference: locked.external_reference,
          description: `Pagamento ${module} #${referenceId}`,
          payer: { customer_id: metadata.mercadoPagoCustomerId },
          transactions: {
            payments: [{
              amount,
              payment_method: {
                id: metadata.paymentMethod,
                type: metadata.paymentType,
                token: decryptToken(locked.encrypted_payment_token),
                installments: 1,
              },
            }],
          },
        }),
      });
      const providerOrderId = String(order?.id ?? "");
      if (!providerOrderId) throw new Error("invalid_mercado_pago_order_response");
      const providerPaymentId = String(order?.transactions?.payments?.[0]?.id ?? "");
      const normalizedStatus = automaticPaymentStatus(order);
      await db.execute(sql`UPDATE payment_transactions SET provider_order_id = ${providerOrderId},
        provider_payment_id = ${providerPaymentId || null}, encrypted_payment_token = NULL,
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(providerPaymentId ? { mercadoPagoTransactionId: providerPaymentId } : {})}::jsonb,
        status = ${normalizedStatus}, updated_at = NOW() WHERE id = ${locked.id}`);
      return { ...locked, provider_order_id: providerOrderId, provider_payment_id: providerPaymentId || null, status: normalizedStatus, pix: null };
    } else {
      throw new Error("payment_token_required");
    }
    const deviceId = typeof metadata.deviceId === "string" && DEVICE_ID_RE.test(metadata.deviceId) ? metadata.deviceId : "";
    const payment = await mp("/v1/payments", token, {
      method: "POST",
      headers: { "X-Idempotency-Key": locked.idempotency_key, ...(deviceId ? { "X-meli-session-id": deviceId } : {}) },
      body: JSON.stringify(payload)
    });
    const status = String(payment.status);
    const normalizedStatus = status === "approved" ? "approved" : status === "rejected" ? "rejected" : "pending";
    const pix = sanitizedPixData(payment.point_of_interaction?.transaction_data);
    await db.execute(sql`UPDATE payment_transactions SET provider_payment_id = ${String(payment.id)},
      encrypted_payment_token = NULL,
      metadata = CASE WHEN ${normalizedStatus} = 'pending' AND ${pix !== null} THEN COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ pix })}::jsonb ELSE COALESCE(metadata, '{}'::jsonb) - 'pix' END,
      status = ${normalizedStatus}, updated_at = NOW() WHERE id = ${locked.id}`);
    if (normalizedStatus === "rejected") {
      const failure = { code: "provider_rejected", providerCode: String(payment.status_detail ?? "") };
      console.error(`[pagamento ${module} #${referenceId}] ${locked.method} recusado:`, JSON.stringify(failure));
      await db.execute(sql`UPDATE payment_transactions SET
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: failure })}::jsonb
        WHERE id = ${locked.id}`);
    }
    const result = { ...locked, provider_payment_id: String(payment.id), status: normalizedStatus, pix: normalizedStatus === "pending" ? pix : null };
    return result;
  } catch (error) {
    const details = mercadoPagoFailure(error);
    console.error(`[pagamento ${module} #${referenceId}] ${locked.method} falhou:`, JSON.stringify(details));
    if (!gotaxiCharge && error instanceof MercadoPagoApiError && (error.status === 401 || error.status === 403)) {
      await invalidateSellerConnection(sellerId, error.providerCode || String(error.status));
    }
    if (locked.method === "card" && error instanceof MercadoPagoApiError && [400, 404, 422].includes(error.status)) {
      const failure = { ...details, code: "card_token_invalid", providerCode: details.code };
      if (gotaxiCharge && error.status === 404 && typeof metadata.mercadoPagoCardId === "string") {
        // Saved under previous Mercado Pago credentials: force the customer to register the card again.
        await db.execute(sql`DELETE FROM customer_mercado_pago_cards
          WHERE customer_id = ${locked.customer_id} AND mercado_pago_card_id = ${metadata.mercadoPagoCardId}`);
      }
      await db.execute(sql`UPDATE payment_transactions SET status = 'rejected', encrypted_payment_token = NULL,
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: failure })}::jsonb,
        updated_at = NOW() WHERE id = ${locked.id} AND status = 'processing'`);
      return { ...locked, status: "rejected", failure: failure.code };
    }
    if (locked.method === "card" && error instanceof MercadoPagoApiError && error.status === 402) {
      const failure = { ...details, code: error.providerCode || "payment_required" };
      await db.execute(sql`UPDATE payment_transactions SET status = 'rejected',
        encrypted_payment_token = NULL,
        metadata = (COALESCE(metadata, '{}'::jsonb) - 'paymentFailure') || ${JSON.stringify({ paymentFailure: failure })}::jsonb,
        updated_at = NOW() WHERE id = ${locked.id} AND status = 'processing'`);
      return { ...locked, status: "rejected", failure: failure.code };
    }
    // Transport errors and provider 5xx responses are indeterminate. Retain the
    // encrypted one-use token and stable idempotency key for a safe retry.
    await db.execute(sql`UPDATE payment_transactions SET status = 'pending',
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: details })}::jsonb,
      updated_at = NOW() WHERE id = ${locked.id} AND status = 'processing'`);
    throw error;
  }
}

router.get("/options/:empresaId", async (req, res) => {
  const empresaId = Number(req.params.empresaId); if (!Number.isInteger(empresaId) || empresaId <= 0) { res.status(400).json({ error: "invalid_empresa_id" }); return; }
  const c = await db.execute(sql`SELECT enabled, direct_payment_enabled FROM empresa_mercado_pago_configs WHERE empresa_id = ${empresaId} LIMIT 1`);
  const partner = c.rows[0] as any;
  const global = await globalMercadoPagoConfig();
  const partnerEnabled = partner ? !!partner.enabled : true;
  await ensureEmpresaMercadoPagoSchema();
  const pixConnection = await db.execute(sql`SELECT 1 FROM empresa_mercado_pago_connections WHERE empresa_id = ${empresaId} AND status = 'active' LIMIT 1`);
  res.json({ empresaId, mercadoPago: globalIntegrationConfigured(global) && partnerEnabled, directPayment: partner ? !!partner.direct_payment_enabled : true, wallet: await carteiraServicosAtiva(), partnerPix: !!pixConnection.rows[0], ...BETA });
});
router.get("/partner-config", requirePartner, async (req, res) => {
  const r = await db.execute(sql`SELECT enabled, direct_payment_enabled FROM empresa_mercado_pago_configs WHERE empresa_id = ${(req as any).empresaId} LIMIT 1`);
  const partner = r.rows[0] as any;
  const global = await globalMercadoPagoConfig();
  res.json({
    mercadoPagoEnabled: partner ? !!partner.enabled : true,
    directPaymentEnabled: partner ? !!partner.direct_payment_enabled : true,
    configured: globalIntegrationConfigured(global),
    ...BETA,
  });
});
router.put("/partner-options", requirePartner, async (req, res) => {
  const b = req.body || {};
  if (b.publicKey !== undefined || b.userId !== undefined || b.accessToken !== undefined) {
    res.status(403).json({ error: "partner_credentials_admin_only", message: "Credenciais do Mercado Pago são administradas pelo Super Admin" });
    return;
  }
  const global = await globalMercadoPagoConfig();
  const configured = globalIntegrationConfigured(global);
  if (b.mercadoPagoEnabled && !configured) {
    res.status(400).json({ error: "mercado_pago_not_configured", message: "A integração global do Mercado Pago ainda não foi ativada pela GoTaxi" });
    return;
  }
  await db.execute(sql`INSERT INTO empresa_mercado_pago_configs (empresa_id, enabled, direct_payment_enabled)
    VALUES (${(req as any).empresaId}, ${!!b.mercadoPagoEnabled}, ${b.directPaymentEnabled !== false})
    ON CONFLICT (empresa_id) DO UPDATE SET enabled = EXCLUDED.enabled, direct_payment_enabled = EXCLUDED.direct_payment_enabled, updated_at = NOW()`);
  res.json({ mercadoPagoEnabled: !!b.mercadoPagoEnabled, directPaymentEnabled: b.directPaymentEnabled !== false, configured, ...BETA });
});
router.put("/partner-config", requirePartner, (_req, res) => {
  res.status(403).json({ error: "global_credentials_only", message: "Parceiros não possuem credenciais do Mercado Pago" });
});
router.get("/admin/partner-config/:empresaId", requireAdmin, async (req, res) => {
  const empresaId = Number(req.params.empresaId);
  if (!Number.isInteger(empresaId) || empresaId <= 0) { res.status(400).json({ error: "invalid_empresa_id" }); return; }
  const r = await db.execute(sql`SELECT enabled, direct_payment_enabled FROM empresa_mercado_pago_configs WHERE empresa_id = ${empresaId} LIMIT 1`);
  const x = r.rows[0] as any;
  const global = await globalMercadoPagoConfig();
  res.json({
    empresaId,
    publicKey: "",
    userId: "",
    mercadoPagoEnabled: x ? !!x.enabled : true,
    directPaymentEnabled: x ? !!x.direct_payment_enabled : true,
    configured: globalIntegrationConfigured(global),
    ...BETA,
  });
});
router.put("/admin/partner-config/:empresaId", requireAdmin, async (req, res) => {
  const empresaId = Number(req.params.empresaId);
  if (!Number.isInteger(empresaId) || empresaId <= 0) { res.status(400).json({ error: "invalid_empresa_id" }); return; }
  const b = req.body || {};
  if (b.publicKey !== undefined || b.userId !== undefined || b.accessToken !== undefined) {
    res.status(400).json({ error: "global_credentials_only", message: "As credenciais devem ser configuradas em Financeiro > Mercado Pago" });
    return;
  }
  await db.execute(sql`INSERT INTO empresa_mercado_pago_configs (empresa_id, enabled, direct_payment_enabled)
    VALUES (${empresaId}, ${!!b.mercadoPagoEnabled}, ${b.directPaymentEnabled !== false})
    ON CONFLICT (empresa_id) DO UPDATE SET enabled = EXCLUDED.enabled, direct_payment_enabled = EXCLUDED.direct_payment_enabled, updated_at = NOW()`);
  const global = await globalMercadoPagoConfig();
  res.json({ empresaId, mercadoPagoEnabled: !!b.mercadoPagoEnabled, directPaymentEnabled: b.directPaymentEnabled !== false, configured: globalIntegrationConfigured(global), ...BETA });
});
router.get("/admin/config", requireAdmin, async (_req, res) => {
  const config = await globalMercadoPagoConfig();
  res.json({ publicKey: config.publicKey, configured: globalCredentialsAvailable(config) && globalCredentialEnvironmentMatches(config), enabled: config.enabled, environment: config.environment, sandbox: config.environment === "sandbox", ...BETA });
});
router.put("/admin/config", requireAdmin, async (req, res) => {
  const b = req.body || {};
  const environment = b.environment === "sandbox" ? "sandbox" : "production";
  if (b.accessToken !== undefined && (typeof b.accessToken !== "string" || b.accessToken.trim().length < 10)) {
    res.status(400).json({ error: "invalid_access_token", message: "Access Token inválido" });
    return;
  }
  try {
    const previous = await globalMercadoPagoConfig();
    const publicKey = typeof b.publicKey === "string" ? b.publicKey.trim() : previous.publicKey;
    const environmentChanged = environment !== previous.environment;
    if (environment === "sandbox" && publicKey && !publicKey.startsWith("TEST-")) {
      res.status(400).json({ error: "invalid_public_key_environment", message: "No ambiente de teste, use uma Public Key iniciada por TEST-." }); return;
    }
    if (environment === "production" && publicKey && !publicKey.startsWith("APP_USR-")) {
      res.status(400).json({ error: "invalid_public_key_environment", message: "No ambiente de produção, use uma Public Key iniciada por APP_USR-." }); return;
    }
    if (b.accessToken !== undefined) {
      const accessToken = b.accessToken.trim();
      const validPrefix = environment === "sandbox" ? accessToken.startsWith("TEST-") : accessToken.startsWith("APP_USR-");
      if (!validPrefix) {
        res.status(400).json({ error: "invalid_access_token_environment", message: `O Access Token não pertence ao ambiente de ${environment === "sandbox" ? "teste" : "produção"}.` }); return;
      }
    }
    if (environmentChanged && b.accessToken === undefined) {
      res.status(400).json({ error: "access_token_required_for_environment_change", message: "Informe novamente o Access Token ao trocar o ambiente." }); return;
    }
    const encrypted = b.accessToken === undefined ? previous.encryptedAccessToken : encryptToken(b.accessToken.trim());
    const enabled = !!b.enabled;
    const environmentToken = environment === "sandbox"
      ? process.env.MERCADO_PAGO_ORDERS_TEST_ACCESS_TOKEN || process.env.MERCADO_PAGO_TEST_ACCESS_TOKEN
      : process.env.MERCADO_PAGO_ACCESS_TOKEN;
    const tokenAvailable = !!encrypted || !!environmentToken;
    if (enabled && (!publicKey || !tokenAvailable)) {
      res.status(400).json({ error: "mercado_pago_credentials_required", message: "Public Key e Access Token são obrigatórios para ativar o Mercado Pago" });
      return;
    }
    await db.execute(sql`INSERT INTO mercado_pago_config (id, public_key, encrypted_access_token, environment, enabled)
      VALUES (1, ${publicKey || null}, ${encrypted || null}, ${environment}, ${enabled})
      ON CONFLICT (id) DO UPDATE SET public_key = EXCLUDED.public_key, encrypted_access_token = EXCLUDED.encrypted_access_token, environment = EXCLUDED.environment, enabled = EXCLUDED.enabled, updated_at = NOW()`);
    res.json({ publicKey, configured: !!publicKey && tokenAvailable, enabled, environment, sandbox: environment === "sandbox", ...BETA });
  } catch (err) {
    (req as any).log?.error({ err: err instanceof Error ? err.message : "unknown" }, "Mercado Pago admin configuration failed");
    res.status(503).json({ error: "credential_encryption_unavailable", message: "Não foi possível armazenar as credenciais de pagamento" });
  }
});
router.get("/admin/fees", requireAdmin, async (_req, res) => res.json({ feesBasisPoints: await fees(), ...BETA }));
router.put("/admin/fees", requireAdmin, async (req, res) => {
  for (const m of METHODS) { const v = Number(req.body?.[m]); if (!Number.isInteger(v) || v < 0 || v > 10000) { res.status(400).json({ error: "invalid_fee", message: `${m} must be basis points from 0 to 10000` }); return; } }
  for (const m of METHODS) await db.execute(sql`INSERT INTO payment_fees (method, percentage_basis_points) VALUES (${m}, ${Number(req.body[m])}) ON CONFLICT (method) DO UPDATE SET percentage_basis_points = EXCLUDED.percentage_basis_points, updated_at = NOW()`);
  res.json({ feesBasisPoints: await fees(), ...BETA });
});
router.get("/cards/config", requireCustomer, async (_req, res) => {
  const config = await globalMercadoPagoConfig();
  if (!globalIntegrationConfigured(config)) { missingCredentials(res); return; }
  // This endpoint intentionally exposes only the SDK key and environment flag.
  res.json({ publicKey: config.publicKey, sandbox: config.environment === "sandbox" });
});
router.get("/cards", requireCustomer, async (req, res) => {
  await ensureServicePaymentSchema();
  const cards = await db.execute(sql`SELECT mercado_pago_card_id, last_four, payment_method, brand, expiration_month, expiration_year
    FROM customer_mercado_pago_cards WHERE customer_id = ${(req as any).customerId} LIMIT 1`);
  const card = cards.rows[0] as any;
  res.json({ card: card ? savedCardResponse(card) : null });
});
router.post("/cards", requireCustomer, async (req, res) => {
  const cardToken = req.body?.cardToken;
  if (!req.body || typeof req.body !== "object" || Object.keys(req.body).some(key => key !== "cardToken") ||
    typeof cardToken !== "string" || cardToken.length < 8 || cardToken.length > 512) {
    res.status(400).json({ error: "invalid_card_token" });
    return;
  }
  const config = await globalMercadoPagoConfig();
  if (!globalIntegrationConfigured(config)) { missingCredentials(res); return; }
  await ensureServicePaymentSchema();
  const customerId = (req as any).customerId as number;
  const users = await db.execute(sql`SELECT nome FROM usuarios WHERE id = ${customerId} AND papel = 'cliente' AND ativo = true LIMIT 1`);
  const user = users.rows[0] as any;
  if (!user) { console.error(`[cartao] cadastro falhou: usuario ${customerId} nao e cliente ativo`); res.status(404).json({ error: "customer_not_found" }); return; }
  const existingRows = await db.execute(sql`SELECT * FROM customer_mercado_pago_cards WHERE customer_id = ${customerId} LIMIT 1`);
  const existing = existingRows.rows[0] as any;
  if (existing?.mercado_pago_card_id) {
    const active = await db.execute(sql`SELECT id FROM payment_transactions
      WHERE customer_id = ${customerId}
        AND status IN ('pending', 'processing')
        AND metadata->>'mercadoPagoCardId' = ${String(existing.mercado_pago_card_id)}
      LIMIT 1`);
    if (active.rows[0]) { res.status(409).json({ error: "saved_card_in_use" }); return; }
  }
  let step = "token";
  let tokenInfo = "";
  try {
    const token = await globalAccessToken();
    // Only the public app and account ids embedded in Mercado Pago's token format are logged.
    const ids = /^(APP_USR|TEST)-(\d+)-\d+-[0-9a-f]+-(\d+)$/.exec(token);
    tokenInfo = `token ${ids ? `${ids[1]} app=${ids[2]} conta=${ids[3]}` : "formato_desconhecido"} origem=${config.encryptedAccessToken ? "super_admin" : "easypanel"} public_key=${config.publicKey.slice(0, 16)}`;
    step = "buscar_cliente";
    const credentialTag = createHash("sha256").update(token).digest("hex").slice(0, 10);
    const mercadoPagoEmail = `cliente-${customerId}-${credentialTag}@clientes.gotaxi.app`;
    // Some Mercado Pago apps are denied customer search (403 by policy); creating the customer may still be allowed.
    const search = await mp(`/v1/customers/search?email=${encodeURIComponent(mercadoPagoEmail)}`, token)
      .catch(error => { if (error instanceof MercadoPagoApiError && error.status === 403) return null; throw error; });
    step = "criar_cliente";
    const knownCustomer = search === null && existing?.mercado_pago_customer_id ? { id: existing.mercado_pago_customer_id } : undefined;
    const providerCustomer = search?.results?.[0] ?? knownCustomer ?? await mp("/v1/customers", token, {
      method: "POST",
      body: JSON.stringify({ email: mercadoPagoEmail, first_name: String(user.nome ?? "").trim().slice(0, 255) || undefined }),
    });
    const mercadoPagoCustomerId = String(providerCustomer?.id ?? "");
    if (!mercadoPagoCustomerId) throw new Error("invalid_mercado_pago_customer_response");
    step = "salvar_cartao";
    const providerCard = await mp(`/v1/customers/${encodeURIComponent(mercadoPagoCustomerId)}/cards`, token, {
      method: "POST",
      body: JSON.stringify({ token: cardToken }),
    });
    const card = providerCardMetadata(providerCard);
    if (card.paymentMethod === "amex") {
      await mp(`/v1/customers/${encodeURIComponent(mercadoPagoCustomerId)}/cards/${encodeURIComponent(card.cardId)}`, token, { method: "DELETE" }).catch(() => undefined);
      res.status(422).json({ error: "card_requires_four_digit_cvv" });
      return;
    }
    const replaced = await db.transaction(async tx => {
      const currentRows = await tx.execute(sql`SELECT * FROM customer_mercado_pago_cards WHERE customer_id = ${customerId} FOR UPDATE`);
      const current = currentRows.rows[0] as any;
      await tx.execute(sql`INSERT INTO customer_mercado_pago_cards
        (customer_id, mercado_pago_customer_id, mercado_pago_card_id, last_four, payment_method, payment_type, brand, expiration_month, expiration_year)
        VALUES (${customerId}, ${mercadoPagoCustomerId}, ${card.cardId}, ${card.lastFour}, ${card.paymentMethod}, ${card.paymentType}, ${card.brand}, ${card.expirationMonth}, ${card.expirationYear})
        ON CONFLICT (customer_id) DO UPDATE SET mercado_pago_customer_id = EXCLUDED.mercado_pago_customer_id,
          mercado_pago_card_id = EXCLUDED.mercado_pago_card_id,
          last_four = EXCLUDED.last_four, payment_method = EXCLUDED.payment_method, payment_type = EXCLUDED.payment_type, brand = EXCLUDED.brand,
          expiration_month = EXCLUDED.expiration_month, expiration_year = EXCLUDED.expiration_year, updated_at = NOW()`);
      return current;
    });
    if (replaced?.mercado_pago_card_id && String(replaced.mercado_pago_card_id) !== card.cardId) {
      await mp(`/v1/customers/${encodeURIComponent(String(replaced.mercado_pago_customer_id))}/cards/${encodeURIComponent(String(replaced.mercado_pago_card_id))}`, token, { method: "DELETE" })
        .catch(error => (req as any).log?.warn({ err: error instanceof Error ? error.message : "unknown" }, "Previous saved card provider deletion failed"));
    }
    res.status(201).json(savedCardResponse({
      mercado_pago_card_id: card.cardId, last_four: card.lastFour, payment_method: card.paymentMethod,
      brand: card.brand, expiration_month: card.expirationMonth, expiration_year: card.expirationYear,
    }));
  } catch (error) {
    console.error(`[cartao] cadastro falhou (etapa ${step}; ${tokenInfo}):`, JSON.stringify(mercadoPagoFailure(error)),
      error instanceof MercadoPagoApiError ? "" : error instanceof Error ? error.message : String(error));
    res.status(502).json({ error: "mercado_pago_card_unavailable" });
  }
});
router.delete("/cards/:cardId", requireCustomer, async (req, res) => {
  const cardId = String(req.params.cardId ?? "");
  if (!cardId || cardId.length > 255) { res.status(400).json({ error: "invalid_card_id" }); return; }
  await ensureServicePaymentSchema();
  const customerId = (req as any).customerId;
  const rows = await db.execute(sql`SELECT * FROM customer_mercado_pago_cards WHERE customer_id = ${customerId} AND mercado_pago_card_id = ${cardId} LIMIT 1`);
  const card = rows.rows[0] as any;
  if (!card) { res.status(404).json({ error: "saved_card_not_found" }); return; }
  const active = await db.execute(sql`SELECT id FROM payment_transactions
    WHERE customer_id = ${customerId}
      AND status IN ('pending', 'processing')
      AND metadata->>'mercadoPagoCardId' = ${cardId}
    LIMIT 1`);
  if (active.rows[0]) { res.status(409).json({ error: "saved_card_in_use" }); return; }
  const config = await globalMercadoPagoConfig();
  if (!globalIntegrationConfigured(config)) { missingCredentials(res); return; }
  try {
    // 404: card/customer belongs to previous Mercado Pago credentials; drop the local copy.
    await mp(`/v1/customers/${encodeURIComponent(String(card.mercado_pago_customer_id))}/cards/${encodeURIComponent(cardId)}`, await globalAccessToken(), { method: "DELETE" })
      .catch(error => { if (!(error instanceof MercadoPagoApiError && error.status === 404)) throw error; });
    await db.execute(sql`DELETE FROM customer_mercado_pago_cards WHERE customer_id = ${customerId} AND mercado_pago_card_id = ${cardId}`);
    res.status(204).send();
  } catch (error) {
    (req as any).log?.error({ err: error instanceof Error ? error.message : "unknown" }, "Saved card deletion failed");
    res.status(502).json({ error: "mercado_pago_card_unavailable" });
  }
});
async function affiliateBalanceCents(customerId: number): Promise<number | null> {
  try {
    const r = await db.execute(sql`SELECT ROUND(saldo * 100)::bigint AS saldo_cents FROM afiliados WHERE usuario_id = ${customerId} LIMIT 1`);
    const row = r.rows[0] as any;
    return row ? Math.max(0, Number(row.saldo_cents ?? 0)) : null;
  } catch {
    return null;
  }
}
router.get("/wallet", requireCustomer, async (req, res) => {
  const customerId = (req as any).customerId;
  await reconcilePendingWalletTopups(customerId);
  const r = await db.execute(sql`SELECT balance_cents FROM customer_wallet_accounts WHERE customer_id = ${customerId} LIMIT 1`);
  res.json({ balanceCents: Number((r.rows[0] as any)?.balance_cents ?? 0), affiliateBalanceCents: await affiliateBalanceCents(customerId), ...BETA });
});
/** Moves affiliate commission balance into the customer's wallet so it can be spent in the app. */
router.post("/wallet/affiliate-transfer", requireCustomer, async (req, res) => {
  const customerId = (req as any).customerId;
  if (!(await carteiraServicosAtiva())) { res.status(403).json({ error: "wallet_disabled", message: "Pagamento com Carteira está desativado." }); return; }
  const amountCents = Number(req.body?.amountCents);
  const clientKey = req.body?.idempotencyKey;
  if (!Number.isInteger(amountCents) || amountCents < 100) { res.status(400).json({ error: "invalid_amount", message: "Valor mínimo R$ 1,00" }); return; }
  if (typeof clientKey !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(clientKey)) { res.status(400).json({ error: "invalid_idempotency_key" }); return; }
  const idempotencyKey = `affiliate_transfer:${customerId}:${clientKey}`;
  try {
    const result = await db.transaction(async tx => {
      const affiliateRows = await tx.execute(sql`SELECT id, ROUND(saldo * 100)::bigint AS saldo_cents FROM afiliados WHERE usuario_id = ${customerId} FOR UPDATE`);
      const affiliate = affiliateRows.rows[0] as any;
      if (!affiliate) return { error: "affiliate_not_found" as const };
      const existing = await tx.execute(sql`SELECT balance_after_cents FROM customer_wallet_ledger WHERE idempotency_key = ${idempotencyKey} LIMIT 1`);
      if (existing.rows[0]) {
        return { transferred: false, balanceCents: Number((existing.rows[0] as any).balance_after_cents), affiliateBalanceCents: Number(affiliate.saldo_cents) };
      }
      if (Number(affiliate.saldo_cents) < amountCents) return { error: "insufficient_affiliate_balance" as const };
      await tx.execute(sql`UPDATE afiliados SET saldo = saldo - (${amountCents}::numeric / 100) WHERE id = ${affiliate.id}`);
      await tx.execute(sql`INSERT INTO customer_wallet_accounts (customer_id, balance_cents) VALUES (${customerId}, 0) ON CONFLICT (customer_id) DO NOTHING`);
      const accountRows = await tx.execute(sql`SELECT id, balance_cents FROM customer_wallet_accounts WHERE customer_id = ${customerId} FOR UPDATE`);
      const account = accountRows.rows[0] as any;
      const balanceCents = Number(account.balance_cents) + amountCents;
      await tx.execute(sql`UPDATE customer_wallet_accounts SET balance_cents = ${balanceCents}, updated_at = NOW() WHERE id = ${account.id}`);
      await tx.execute(sql`INSERT INTO customer_wallet_ledger
        (wallet_account_id, customer_id, transaction_id, direction, amount_cents, balance_after_cents, idempotency_key, description)
        VALUES (${account.id}, ${customerId}, NULL, 'credit', ${amountCents}, ${balanceCents}, ${idempotencyKey}, 'Transferência do saldo de afiliado')`);
      return { transferred: true, balanceCents, affiliateBalanceCents: Number(affiliate.saldo_cents) - amountCents };
    });
    if ("error" in result) {
      res.status(result.error === "affiliate_not_found" ? 404 : 409).json({
        error: result.error,
        message: result.error === "affiliate_not_found" ? "Você ainda não tem perfil de afiliado." : "Saldo de afiliado insuficiente.",
      });
      return;
    }
    res.json(result);
  } catch (error) {
    (req as any).log?.error({ err: error instanceof Error ? error.message : "unknown" }, "Affiliate wallet transfer failed");
    res.status(500).json({ error: "affiliate_transfer_failed" });
  }
});
router.get("/wallet/ledger", requireCustomer, async (req, res) => { const r = await db.execute(sql`SELECT id, direction, amount_cents, balance_after_cents, description, created_at FROM customer_wallet_ledger WHERE customer_id = ${(req as any).customerId} ORDER BY id DESC LIMIT 100`); res.json({ entries: r.rows, ...BETA }); });
router.get("/wallet/topup/pending", requireCustomer, async (req, res) => {
  const rows = await db.execute(sql`SELECT id, gross_amount_cents, metadata FROM payment_transactions
    WHERE customer_id = ${(req as any).customerId} AND module = 'wallet_topup' AND method = 'pix'
      AND status IN ('pending', 'processing') AND metadata->'pix' IS NOT NULL
    ORDER BY id DESC LIMIT 1`);
  const row = rows.rows[0] as any;
  const pix = sanitizedPixData(row?.metadata?.pix);
  res.json({ topup: pix ? { transactionId: Number(row.id), amountCents: Number(row.gross_amount_cents), pix } : null });
});
router.post("/wallet/topup", (req, res, next) => {
  // Log only the outcome, not the customer token, payer data or Pix payload.
  res.once("finish", () => console.info("[wallet_topup] response", { status: res.statusCode }));
  next();
}, requireCustomer, async (req, res) => {
  const amountCents = Number(req.body?.amountCents);
  if (!Number.isInteger(amountCents) || amountCents < 500 || amountCents > 100000000) { res.status(400).json({ error: "invalid_amount_cents" }); return; }
  let stage = "config";
  try {
    const config = await globalMercadoPagoConfig();
    if (!globalIntegrationConfigured(config)) { missingCredentials(res); return; }
    const token = await globalAccessToken();
    if (!token) { missingCredentials(res); return; }
    stage = "payer";
    const customerId = Number((req as any).customerId);
    const users = await db.execute(sql`SELECT email FROM usuarios WHERE id = ${customerId} LIMIT 1`);
    const storedEmail = String((users.rows[0] as any)?.email ?? "").trim().toLowerCase();
    // Phone-only signups get an internal "@cliente.gotaxi" address that Mercado Pago rejects.
    const email = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(storedEmail) && !storedEmail.endsWith("@cliente.gotaxi")
      ? storedEmail
      : `cliente${customerId}@gotaxi.com.br`;
    stage = "record";
    const externalReference = `wallet-topup:${customerId}:${randomUUID()}`;
    const idempotencyKey = `topup:${externalReference}`;
    const tx = await db.execute(sql`INSERT INTO payment_transactions (customer_id, module, reference_id, payment_source, method, status, gross_amount_cents, platform_fee_cents, provider_preference_id, init_point, sandbox_init_point, external_reference, idempotency_key)
      VALUES (${customerId}, 'wallet_topup', ${externalReference}, 'mercado_pago', 'pix', 'pending', ${amountCents}, 0, NULL, NULL, NULL, ${externalReference}, ${idempotencyKey}) RETURNING id`);
    const transactionId = Number((tx.rows[0] as any).id);
    stage = "mercado_pago";
    const payment = await mp("/v1/payments", token, {
      method: "POST", headers: { "X-Idempotency-Key": idempotencyKey },
      body: JSON.stringify({
        transaction_amount: amountCents / 100, description: "Recarga de carteira",
        payment_method_id: "pix", payer: { email }, external_reference: externalReference,
        additional_info: { items: [{ id: "wallet-topup", title: "Recarga de carteira GoTaxi", description: "Crédito na carteira do app GoTaxi", category_id: "services", quantity: 1, unit_price: amountCents / 100 }] },
        notification_url: `${publicApiBaseUrl()}/api/payments/webhook/mercado-pago`,
      }),
    });
    const pix = sanitizedPixData(payment.point_of_interaction?.transaction_data);
    const providerPaymentId = String(payment.id ?? "");
    if (!providerPaymentId || !pix?.qrCode) throw new Error("pix_code_missing");
    stage = "persist_pix";
    await db.execute(sql`UPDATE payment_transactions SET provider_payment_id = ${providerPaymentId},
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ pix })}::jsonb,
      updated_at = NOW() WHERE id = ${transactionId}`);
    // Even an immediately approved provider response must be settled by the verified webhook.
    // Older installed app builds open `initPoint`; Mercado Pago's Pix ticket page serves that role.
    // Mercado Pago may omit ticket_url, so fall back to our own Pix page keyed by the unguessable reference.
    const payUrl = pix.ticketUrl ?? `${publicApiBaseUrl()}/api/payments/pix/${encodeURIComponent(externalReference)}`;
    res.status(201).json({ transactionId, amountCents, pix, initPoint: payUrl, sandboxInitPoint: payUrl, status: payment.status, ...BETA });
  } catch (err) {
    const code = err instanceof MercadoPagoApiError ? err.providerCode : (err as { code?: unknown })?.code;
    console.error("[wallet_topup] failed", {
      stage,
      kind: err instanceof MercadoPagoApiError ? "provider" : err instanceof Error ? err.name : "unknown",
      code: typeof code === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(code) ? code : undefined,
      providerStatus: err instanceof MercadoPagoApiError ? err.status : undefined,
      providerMessage: err instanceof MercadoPagoApiError ? err.providerMessage : undefined,
      providerCauses: err instanceof MercadoPagoApiError ? err.providerCauses : undefined,
    });
    const detail = err instanceof MercadoPagoApiError ? (err.providerMessage || err.providerCauses?.join("; ")) : undefined;
    res.status(502).json({ error: "mercado_pago_unavailable", message: `O Mercado Pago recusou a criação da recarga.${detail ? ` Motivo: ${detail}` : " Confira se as credenciais e o ambiente estão corretos."}`, providerDetail: detail, ...BETA });
  }
});
router.get("/pix/:reference", async (req, res) => {
  const reference = String(req.params.reference ?? "");
  if (!/^wallet-topup:\d+:[0-9a-f-]{36}$/.test(reference)) { res.status(404).send("Pagamento não encontrado."); return; }
  const rows = await db.execute(sql`SELECT gross_amount_cents, status, metadata FROM payment_transactions WHERE external_reference = ${reference} LIMIT 1`);
  const row = rows.rows[0] as any;
  const meta = typeof row?.metadata === "string" ? JSON.parse(row.metadata) : row?.metadata;
  const pix = sanitizedPixData(meta?.pix);
  if (!row || !pix?.qrCode) { res.status(404).send("Pagamento não encontrado."); return; }
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const amount = (Number(row.gross_amount_cents) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const img = pix.qrCodeBase64 && /^[A-Za-z0-9+/=]+$/.test(pix.qrCodeBase64) ? `<img alt="QR Code Pix" src="data:image/png;base64,${pix.qrCodeBase64}">` : "";
  const paid = row.status === "approved";
  res.set("Cache-Control", "no-store").type("html").send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pagar com Pix</title>
<style>body{font-family:system-ui,sans-serif;background:#f1f5f9;margin:0;padding:24px;color:#0f172a}main{max-width:420px;margin:auto;background:#fff;border-radius:16px;padding:24px;text-align:center}img{width:240px;height:240px}textarea{width:100%;height:96px;font-size:12px;border:1px solid #cbd5e1;border-radius:8px;padding:8px;box-sizing:border-box}button{margin-top:12px;width:100%;padding:14px;border:0;border-radius:12px;background:#00B1EA;color:#fff;font-size:16px;font-weight:600}</style></head>
<body><main><h1>Recarga GoTaxi</h1><p style="font-size:22px;font-weight:700">${amount}</p>
${paid ? "<p><strong>Pagamento confirmado.</strong> Você já pode voltar ao app.</p>" : `${img}<p>Escaneie o QR Code ou copie o código Pix e pague no app do seu banco.</p>
<textarea id="c" readonly>${esc(pix.qrCode)}</textarea><button onclick="navigator.clipboard.writeText(document.getElementById('c').value).then(()=>this.textContent='Código copiado!')">Copiar código Pix</button>
<p style="font-size:13px;color:#64748b">O saldo entra na carteira após a confirmação do pagamento.</p>`}</main></body></html>`);
});
router.post("/checkout", requireCustomer, async (req, res) => {
  const { module, referenceId, mercadoPagoMethod, paymentToken } = req.body || {};
  const deviceId = typeof req.body?.deviceId === "string" && DEVICE_ID_RE.test(req.body.deviceId) ? req.body.deviceId : undefined;
  const deviceStatus = typeof req.body?.deviceStatus === "string" && /^[a-z0-9-]{1,20}$/.test(req.body.deviceStatus) ? req.body.deviceStatus : "app-antigo";
  const requestedPaymentSource = req.body?.paymentSource;
  const paymentSource = requestedPaymentSource === "carteira" ? "wallet" : requestedPaymentSource;
  if (typeof module !== "string" || typeof referenceId !== "string" || !["mercado_pago", "wallet"].includes(paymentSource) || !METHODS.includes(mercadoPagoMethod)) { res.status(400).json({ error: "invalid_checkout_request" }); return; }
  if (isPartnerPaymentModule(module)) {
    const partnerReference = Number(referenceId);
    if (!Number.isInteger(partnerReference) || partnerReference <= 0) { res.status(400).json({ error: "invalid_checkout_request" }); return; }
    await partnerCheckout(req, res, { module, referenceId: partnerReference, paymentSource, method: mercadoPagoMethod, paymentToken, deviceId, deviceStatus });
    return;
  }
  if (!["motorista", "entrega"].includes(module)) { res.status(400).json({ error: "checkout_only_available_for_service_finalization" }); return; }
  await ensureServicePaymentSchema();
  const order = await resolveAmount(module, referenceId);
  if (!order) { res.status(404).json({ error: "authoritative_order_not_found" }); return; }
  const customerId = (req as any).customerId;
  let savedCard: any = null;
  let payerEmail = "";
  let payerInfo: Record<string, string> = {};
  if (mercadoPagoMethod === "card") {
    if (typeof paymentToken !== "string" || paymentToken.length < 8 || paymentToken.length > 512) {
      res.status(400).json({ error: "invalid_payment_token" }); return;
    }
    const cardRows = await db.execute(sql`SELECT mercado_pago_customer_id, mercado_pago_card_id, payment_method, payment_type FROM customer_mercado_pago_cards WHERE customer_id = ${customerId} LIMIT 1`);
    savedCard = cardRows.rows[0] as any;
    if (!savedCard?.mercado_pago_customer_id || !savedCard?.mercado_pago_card_id) { res.status(409).json({ error: "saved_card_required" }); return; }
    payerEmail = `cliente-${customerId}@clientes.gotaxi.app`;
    const payerRows = await db.execute(sql`SELECT nome, telefone, criado_em FROM usuarios WHERE id = ${customerId} LIMIT 1`);
    const payerRow = payerRows.rows[0] as any;
    const [firstName, ...lastNames] = String(payerRow?.nome ?? "").trim().split(/\s+/);
    const phone = String(payerRow?.telefone ?? "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
    payerInfo = {
      ...(firstName ? { payerFirstName: firstName.slice(0, 100) } : {}),
      ...(lastNames.length ? { payerLastName: lastNames.join(" ").slice(0, 100) } : {}),
      ...(/^\d{10,11}$/.test(phone) ? { payerPhone: phone } : {}),
      ...(payerRow?.criado_em ? { payerSince: new Date(payerRow.criado_em).toISOString() } : {}),
    };
  } else if (paymentToken !== undefined) {
    res.status(400).json({ error: "payment_token_only_supported_for_card" }); return;
  }
  const service = module === "motorista"
    ? await db.execute(sql`SELECT empresa_id, customer_id, status, payment_source FROM corridas WHERE id = ${Number(referenceId)} LIMIT 1`)
    : await db.execute(sql`SELECT empresa_id, customer_id, status, payment_source FROM entregas WHERE id = ${Number(referenceId)} LIMIT 1`);
  const serviceRow = service.rows[0] as any;
  if (!serviceRow || Number(serviceRow.empresa_id) !== order.empresaId || Number(serviceRow.customer_id) !== customerId) { res.status(403).json({ error: "service_not_owned_by_customer" }); return; }
  if (serviceRow.payment_source !== paymentSource || ["concluida", "entregue", "cancelada"].includes(String(serviceRow.status))) { res.status(409).json({ error: "service_not_eligible_for_payment_staging" }); return; }
  try {
    const method = mercadoPagoMethod as Method;
    const attempt = randomUUID();
    const idempotencyKey = attempt;
    const externalReference = method === "card"
      ? `svc-${Number(referenceId)}-${attempt}`
      : `service_${module}_${referenceId}`;
    // Method fees are processing/customer pricing, never the Marketplace commission.
    // Snapshot the driver's configured GoTaxi commission only when a seller is assigned.
    const stagedSellerId = await assignedServiceSeller(module as "motorista" | "entrega", referenceId);
    const stagedCommission = stagedSellerId ? await db.execute(sql`SELECT percentual_repasse FROM motoristas_app WHERE id = ${stagedSellerId} LIMIT 1`) : null;
    const stagedPercent = stagedSellerId ? pctApp((stagedCommission?.rows[0] as any)?.percentual_repasse) : null;
    const feeCents = stagedPercent === null ? 0 : Math.min(order.amountCents, Math.round(order.amountCents * stagedPercent / 100));
    const cardMetadata = method === "card" ? {
      payerEmail,
      mercadoPagoCustomerId: String(savedCard.mercado_pago_customer_id),
      mercadoPagoCardId: String(savedCard.mercado_pago_card_id),
      paymentMethod: String(savedCard.payment_method),
      paymentType: String(savedCard.payment_type),
      paymentAttempt: attempt,
      ...payerInfo,
      ...(deviceId ? { deviceId } : {}),
      deviceStatus,
    } : {};
    const marketplaceMetadata = stagedPercent === null ? {} : {
      motoristaId: stagedSellerId,
      marketplaceCommissionPercent: stagedPercent,
      marketplaceFeeCents: feeCents,
    };
    const staged = await db.transaction(async tx => {
      const previous = await tx.execute(sql`SELECT id, customer_id, status, payment_source, method FROM payment_transactions
        WHERE module = ${module} AND reference_id = ${referenceId} FOR UPDATE`);
      if (previous.rows.length > 1) return { conflict: "ambiguous_existing_payment_intents" };
      const current = previous.rows[0] as any;
      if (current) {
        if (Number(current.customer_id) !== customerId) return { conflict: "payment_intent_already_exists" };
        if (current.payment_source !== paymentSource) return { conflict: "payment_intent_already_exists" };
        if (current.status === "rejected" && current.method === "card" && method === "card") {
          const reset = await tx.execute(sql`UPDATE payment_transactions SET status = 'pending',
            gross_amount_cents = ${order.amountCents}, platform_fee_cents = ${feeCents},
            provider_order_id = NULL, provider_payment_id = NULL,
            external_reference = ${externalReference}, idempotency_key = ${idempotencyKey},
            encrypted_payment_token = ${encryptToken(paymentToken)},
            metadata = jsonb_strip_nulls(jsonb_build_object('sellerMercadoPagoUserId', metadata->'sellerMercadoPagoUserId'))
              || ${JSON.stringify({ ...cardMetadata, ...marketplaceMetadata })}::jsonb, updated_at = NOW()
            WHERE id = ${current.id} AND status = 'rejected' RETURNING id`);
          return { row: reset.rows[0], reset: true };
        }
        return { row: current, reset: false };
      }
      const inserted = await tx.execute(sql`INSERT INTO payment_transactions (empresa_id, customer_id, module, reference_id, payment_source, method, status, gross_amount_cents, platform_fee_cents, external_reference, idempotency_key, encrypted_payment_token, metadata)
        VALUES (${order.empresaId}, ${customerId}, ${module}, ${referenceId}, ${paymentSource}, ${paymentSource === "wallet" ? "wallet" : method}, 'pending', ${order.amountCents}, ${feeCents}, ${externalReference}, ${idempotencyKey}, ${method === "card" ? encryptToken(paymentToken) : null}, ${JSON.stringify({ ...cardMetadata, ...marketplaceMetadata })}::jsonb) RETURNING id`);
      return { row: inserted.rows[0], reset: false, created: true };
    });
    if (staged.conflict) { res.status(409).json({ error: staged.conflict }); return; }
    const stagedRow = staged.row as any;
    const response = { transactionId: stagedRow.id, status: staged.reset || staged.created ? "pending" : stagedRow.status, paymentStatus: staged.reset || staged.created ? "pendente" : paymentState(String(stagedRow.status), paymentSource), chargedAtFinalization: true, ...BETA };
    if (staged.created || staged.reset) res.status(201).json(response);
    else res.json(response);
  } catch (err: any) {
    if (err?.code === "23505" || err?.cause?.code === "23505") {
      const concurrent = await db.execute(sql`SELECT id, status FROM payment_transactions WHERE module = ${module} AND reference_id = ${referenceId} LIMIT 1`);
      if (concurrent.rows[0]) {
        const row = concurrent.rows[0] as any;
        res.json({ transactionId: row.id, status: row.status, paymentStatus: paymentState(String(row.status), paymentSource), chargedAtFinalization: true, ...BETA });
        return;
      }
    }
    (req as any).log?.error({ err: err instanceof Error ? err.message : "unknown" }, "payment staging failed"); res.status(500).json({ error: "payment_staging_failed", ...BETA });
  }
});
router.get("/services/:module/:referenceId/status", requireCustomer, async (req, res) => {
  const module = String(req.params.module);
  const referenceId = Number(req.params.referenceId);
  const customerId = (req as any).customerId;
  if (!["motorista", "entrega"].includes(module) || !Number.isInteger(referenceId) || referenceId <= 0) { res.status(400).json({ error: "invalid_service_reference" }); return; }
  await ensureServicePaymentSchema();
  const services = module === "motorista"
    ? await db.execute(sql`SELECT id, empresa_id, payment_source FROM corridas WHERE id = ${referenceId} AND customer_id = ${customerId} LIMIT 1`)
    : await db.execute(sql`SELECT id, empresa_id, payment_source FROM entregas WHERE id = ${referenceId} AND customer_id = ${customerId} LIMIT 1`);
  const service = services.rows[0] as any;
  if (!service) { res.status(404).json({ error: "service_not_found" }); return; }
  if (service.payment_source === "direto") {
    res.json({ module, referenceId, paymentSource: "direto", paymentStatus: "direto", status: "direct", method: null, pix: null });
    return;
  }
  const rows = await db.execute(sql`SELECT status, method, payment_source, metadata, provider_order_id,
    provider_payment_id, external_reference, gross_amount_cents
    FROM payment_transactions WHERE module = ${module} AND reference_id = ${String(referenceId)}`);
  if (rows.rows.length !== 1) { res.status(409).json({ error: "payment_intent_not_available" }); return; }
  const transaction = rows.rows[0] as any;
  let rawStatus = String(transaction.status);
  if (rawStatus === "pending" && transaction.method === "card" && transaction.provider_order_id) {
    try {
      const token = await globalAccessToken();
      if (!token) { missingCredentials(res); return; }
      const order = await mp(`/v1/orders/${encodeURIComponent(String(transaction.provider_order_id))}`, token);
      const providerAmountCents = Math.round(Number(order.total_amount) * 100);
      if (String(order.external_reference ?? "") !== String(transaction.external_reference) ||
        providerAmountCents !== Number(transaction.gross_amount_cents)) {
        res.status(502).json({ error: "invalid_payment_reference_or_amount" }); return;
      }
      const reconciled = automaticPaymentStatus(order);
      if (TERMINAL_STATUSES.has(reconciled)) {
        const providerPaymentId = String(order?.transactions?.payments?.[0]?.id ?? "");
        await db.execute(sql`UPDATE payment_transactions SET status = ${reconciled},
          provider_payment_id = ${providerPaymentId || transaction.provider_payment_id || null},
          encrypted_payment_token = NULL, updated_at = NOW()
          WHERE module = ${module} AND reference_id = ${String(referenceId)} AND status = 'pending'`);
        rawStatus = reconciled;
      }
    } catch (error) {
      (req as any).log?.warn({ err: error instanceof Error ? error.message : "unknown" }, "Mercado Pago order status reconciliation failed");
      res.status(502).json({ error: "payment_status_reconciliation_failed" }); return;
    }
  }
  const pending = !TERMINAL_STATUSES.has(rawStatus);
  const pix = pending && transaction.method === "pix" ? sanitizedPixData(transaction.metadata?.pix) : null;
  res.json({
    module,
    referenceId,
    paymentSource: transaction.payment_source === "wallet" ? "wallet" : "mercado_pago",
    paymentStatus: paymentState(rawStatus, String(transaction.payment_source)),
    status: rawStatus,
    method: transaction.method,
    pix,
  });
});
router.post("/services/:module/:referenceId/cancel", requireCustomer, async (req, res) => {
  const module = String(req.params.module);
  const referenceId = Number(req.params.referenceId);
  const customerId = (req as any).customerId;
  if (!["motorista", "entrega"].includes(module) || !Number.isInteger(referenceId) || referenceId <= 0) { res.status(400).json({ error: "invalid_service_reference" }); return; }
  await ensureServicePaymentSchema();
  if (module === "motorista") await ensureViagemSchema();
  let taxaCancelamento = 0;
  const result = await db.transaction(async tx => {
    let paymentSource = "direto";
    if (module === "motorista") {
      const rows = await tx.execute(sql`SELECT id, empresa_id, status, COALESCE(payment_source, 'direto') AS payment_source FROM corridas WHERE id = ${referenceId} AND customer_id = ${customerId} FOR UPDATE`);
      const service = rows.rows[0] as any;
      if (!service) return "not_found";
      if (!["aguardando", "aceita", "a_caminho"].includes(String(service.status))) return "not_cancellable";
      paymentSource = String(service.payment_source);
      await tx.execute(sql`SELECT id FROM corridas_solicitadas WHERE corrida_id = ${referenceId} FOR UPDATE`);
    } else {
      const rows = await tx.execute(sql`SELECT id, empresa_id, status, COALESCE(payment_source, 'direto') AS payment_source FROM entregas WHERE id = ${referenceId} AND customer_id = ${customerId} FOR UPDATE`);
      const service = rows.rows[0] as any;
      if (!service) return "not_found";
      if (!["pendente", "aguardando"].includes(String(service.status))) return "not_cancellable";
      paymentSource = String(service.payment_source);
      await tx.execute(sql`SELECT id FROM entregas_solicitadas WHERE entrega_id = ${referenceId} FOR UPDATE`);
    }
    if (paymentSource !== "direto") {
      const intents = await tx.execute(sql`SELECT id, status FROM payment_transactions WHERE module = ${module} AND reference_id = ${String(referenceId)} FOR UPDATE`);
      if (intents.rows.length !== 1 || String((intents.rows[0] as any).status) !== "pending") return "payment_not_cancellable";
      await tx.execute(sql`UPDATE payment_transactions SET status = 'cancelled',
        encrypted_payment_token = NULL,
        metadata = COALESCE(metadata, '{}'::jsonb) - 'pix', updated_at = NOW()
        WHERE id = ${(intents.rows[0] as any).id} AND status = 'pending'`);
    }
    if (module === "motorista") {
      taxaCancelamento = await registrarTaxaCancelamento(tx, referenceId, customerId);
      await liberarTaxasReservadas(tx, referenceId);
      await tx.execute(sql`UPDATE corridas SET status = 'cancelada', cancelado_em = NOW() WHERE id = ${referenceId}`);
      await tx.execute(sql`UPDATE corridas_solicitadas SET status = 'cancelada' WHERE corrida_id = ${referenceId} AND status NOT IN ('finalizada','cancelada')`);
    } else {
      await tx.execute(sql`UPDATE entregas SET status = 'cancelada' WHERE id = ${referenceId}`);
      await tx.execute(sql`UPDATE entregas_solicitadas SET status = 'cancelada' WHERE entrega_id = ${referenceId} AND status NOT IN ('finalizada','cancelada')`);
    }
    return "cancelled";
  });
  if (result === "not_found") { res.status(404).json({ error: "service_not_found" }); return; }
  if (result === "not_cancellable") { res.status(409).json({ error: "service_not_cancellable" }); return; }
  if (result === "payment_not_cancellable") { res.status(409).json({ error: "payment_not_cancellable" }); return; }
  res.json({ cancelled: true, module, referenceId, taxa_cancelamento: taxaCancelamento });
});
router.post("/webhook/mercado-pago", async (req, res) => {
  const providerObjectId = String(req.body?.data?.id ?? req.query["data.id"] ?? "");
  const eventType = String(req.body?.type ?? req.query.type ?? "payment");
  const isOrderEvent = eventType.toLowerCase().includes("order") || providerObjectId.startsWith("ORD");
  const eventId = String(req.headers["x-request-id"] ?? `${eventType}:${providerObjectId}`);
  if (!providerObjectId) { res.status(400).json({ error: "missing_provider_object_id" }); return; }
  if (!validWebhookSignature(req, providerObjectId)) { res.status(401).json({ error: "invalid_webhook_signature" }); return; }
  try {
    const recorded = await db.execute(sql`INSERT INTO mercado_pago_webhook_events (provider_event_id, provider_payment_id, event_type) VALUES (${eventId}, ${providerObjectId}, ${eventType}) ON CONFLICT (provider_event_id) DO NOTHING RETURNING id`);
    if (!recorded.rows[0]) { res.json({ received: true, duplicate: true, ...BETA }); return; }
    // Seller identity comes only from our persisted transaction, never webhook data.
    const known = await db.execute(sql`SELECT metadata, module FROM payment_transactions
      WHERE provider_payment_id = ${isOrderEvent ? null : providerObjectId}
         OR provider_order_id = ${isOrderEvent ? providerObjectId : null} LIMIT 1`);
    let knownTransaction = known.rows[0] as any;
    // PDV payment links: the payment ID only exists after the customer pays. The
    // hint only selects which seller token to query; amount and reference are verified below.
    const pdvTransactionHint = Number(req.query.pdv_tx);
    if (!knownTransaction && Number.isInteger(pdvTransactionHint) && pdvTransactionHint > 0) {
      const match = await db.execute(sql`SELECT metadata, module FROM payment_transactions
        WHERE id = ${pdvTransactionHint} AND module = ${PDV_MODULE} LIMIT 1`);
      knownTransaction = match.rows[0] as any;
    }
    // Pix notifications may arrive before the create-payment request persists its provider ID.
    if (!knownTransaction && !isOrderEvent) {
      const provisional = await mp(`/v1/payments/${encodeURIComponent(providerObjectId)}`, await globalAccessToken());
      const reference = String(provisional.external_reference ?? "");
      if (reference.startsWith("wallet-topup:")) {
        const match = await db.execute(sql`SELECT metadata, module FROM payment_transactions
          WHERE external_reference = ${reference} AND module = 'wallet_topup' LIMIT 1`);
        knownTransaction = match.rows[0] as any;
      }
      if (reference.startsWith("partner-")) {
        const match = await db.execute(sql`SELECT metadata, module FROM payment_transactions
          WHERE external_reference = ${reference} LIMIT 1`);
        knownTransaction = match.rows[0] as any;
      }
    }
    if (!knownTransaction) {
      await db.execute(sql`DELETE FROM mercado_pago_webhook_events WHERE provider_event_id = ${eventId}`);
      res.status(503).json({ error: "payment_transaction_not_yet_correlated" });
      return;
    }
    const knownSellerId = Number(knownTransaction.metadata?.motoristaId);
    const token = ["motorista", "entrega"].includes(String(knownTransaction.module)) && knownTransaction.metadata?.chargeAccount !== "gotaxi"
      ? await sellerAccessToken(knownSellerId, String(knownTransaction.metadata?.sellerMercadoPagoUserId || ""))
      : knownTransaction.module === PDV_MODULE || (isPartnerPaymentModule(knownTransaction.module) && knownTransaction.metadata?.chargeAccount === "parceiro")
        ? await empresaSellerAccessToken(Number(knownTransaction.metadata?.empresaId), String(knownTransaction.metadata?.sellerMercadoPagoUserId || ""))
        : await globalAccessToken();
    if (!token) {
      await db.execute(sql`DELETE FROM mercado_pago_webhook_events WHERE provider_event_id = ${eventId}`);
      missingCredentials(res);
      return;
    }
    const providerObject = await mp(isOrderEvent
      ? `/v1/orders/${encodeURIComponent(providerObjectId)}`
      : `/v1/payments/${encodeURIComponent(providerObjectId)}`, token);
    const providerPaymentId = String(isOrderEvent ? providerObject?.transactions?.payments?.[0]?.id ?? "" : providerObjectId);
    const providerOrderId = isOrderEvent ? String(providerObject.id) : "";
    const external = String(providerObject.external_reference || "");
    let found = await db.execute(sql`SELECT id, module, method, reference_id, customer_id, gross_amount_cents, status, external_reference
      FROM payment_transactions
      WHERE (${providerPaymentId || null}::text IS NOT NULL AND provider_payment_id = ${providerPaymentId || null})
         OR (${providerOrderId || null}::text IS NOT NULL AND provider_order_id = ${providerOrderId || null})
      LIMIT 1 FOR UPDATE`);
    // Provider IDs are authoritative once persisted. The external-reference
    // fallback is only for the create/webhook race and must match this attempt.
    if (!found.rows[0] && external) {
      found = await db.execute(sql`SELECT id, module, method, reference_id, customer_id, gross_amount_cents, status, external_reference
        FROM payment_transactions WHERE external_reference = ${external} LIMIT 1 FOR UPDATE`);
    }
    const transaction = found.rows[0] as any;
    if (!transaction) { res.json({ received: true, unmatched: true, ...BETA }); return; }
    const providerAmountCents = Math.round(Number(isOrderEvent ? providerObject.total_amount : providerObject.transaction_amount) * 100);
    const validCurrency = isOrderEvent || String(providerObject.currency_id) === "BRL";
    if (external !== transaction.external_reference || !validCurrency || providerAmountCents !== Number(transaction.gross_amount_cents)) {
      res.status(400).json({ error: "invalid_payment_reference_or_amount" }); return;
    }
    const rawStatus = isOrderEvent ? automaticPaymentStatus(providerObject) : String(providerObject.status);
    const candidateStatus = rawStatus === "in_process" ? "processing" : rawStatus;
    const knownStatus = ["approved", "pending", "processing", "rejected", "cancelled", "refunded"].includes(candidateStatus) ? candidateStatus : "pending";
    // A PDV payment link accepts new attempts after a rejected card, so a rejection keeps it open.
    const status = transaction.module === PDV_MODULE && transaction.method === "link" && knownStatus === "rejected" ? "pending" : knownStatus;
    if (TERMINAL_STATUSES.has(String(transaction.status)) && String(transaction.status) !== status) {
      res.json({ received: true, ignored: "non_monotonic_transition", ...BETA }); return;
    }
    if (transaction.module === "wallet_topup" && status === "approved") await creditWallet({
      customerId: Number(transaction.customer_id), amountCents: Number(transaction.gross_amount_cents),
      transactionId: Number(transaction.id),
      idempotencyKey: transaction.method === "pix" ? `mp-topup:${transaction.id}` : `mp-topup:${transaction.id}:${providerPaymentId}`,
      description: transaction.method === "pix" ? "Recarga Pix Mercado Pago" : "Recarga Mercado Pago",
    });
    await db.execute(sql`UPDATE payment_transactions SET
      provider_payment_id = COALESCE(${providerPaymentId || null}, provider_payment_id),
      provider_order_id = COALESCE(${providerOrderId || null}, provider_order_id),
      encrypted_payment_token = CASE WHEN ${TERMINAL_STATUSES.has(status)} THEN NULL ELSE encrypted_payment_token END,
      metadata = COALESCE(metadata, '{}'::jsonb)
        || ${JSON.stringify(providerPaymentId ? { mercadoPagoTransactionId: providerPaymentId } : {})}::jsonb,
      status = ${status}, updated_at = NOW() WHERE id = ${transaction.id}`);
    await db.execute(sql`UPDATE payment_transactions SET
      metadata = CASE WHEN ${TERMINAL_STATUSES.has(status)} THEN COALESCE(metadata, '{}'::jsonb) - 'pix' ELSE metadata END,
      updated_at = NOW() WHERE id = ${transaction.id}`);
    if ((transaction.module === "motorista" || transaction.module === "entrega") && status === "approved") {
      await settleServiceEarning(transaction.module, String(transaction.reference_id), Number(transaction.id));
    }
    if (transaction.module === PDV_MODULE) await syncPdvPedidoPayment(Number(transaction.id));
    if (isPartnerPaymentModule(transaction.module)) await syncPartnerOrderPayment(Number(transaction.id));
    res.json({ received: true, ...BETA });
  } catch (err) {
    await db.execute(sql`DELETE FROM mercado_pago_webhook_events WHERE provider_event_id = ${eventId}`).catch(() => undefined);
    (req as any).log?.error({ err: err instanceof Error ? err.message : "unknown" }, "Mercado Pago webhook failed");
    res.status(502).json({ error: "webhook_processing_failed" });
  }
});
router.get("/transactions/:id", requireCustomer, async (req, res) => {
  const id = Number(req.params.id); if (!Number.isInteger(id)) { res.status(400).json({ error: "invalid_transaction_id" }); return; }
  await reconcilePendingWalletTopups((req as any).customerId);
  const rows = await db.execute(sql`SELECT id, module, reference_id, payment_source, method, status, gross_amount_cents, platform_fee_cents, init_point, sandbox_init_point, created_at, updated_at FROM payment_transactions WHERE id = ${id} AND customer_id = ${(req as any).customerId} LIMIT 1`);
  if (!rows.rows[0]) { res.status(404).json({ error: "not_found" }); return; } res.json({ transaction: rows.rows[0], ...BETA });
});
router.get("/partner-transactions", requirePartner, async (req, res) => {
  const rows = await db.execute(sql`SELECT id, module, reference_id, payment_source, method, status, gross_amount_cents, platform_fee_cents, provider_payment_id, created_at FROM payment_transactions WHERE empresa_id = ${(req as any).empresaId} ORDER BY id DESC LIMIT 100`);
  const summary = await db.execute(sql`SELECT COUNT(*)::int AS count, COALESCE(SUM(gross_amount_cents) FILTER (WHERE status = 'approved'), 0)::int AS approved_gross_cents, COALESCE(SUM(platform_fee_cents) FILTER (WHERE status = 'approved'), 0)::int AS platform_fee_cents FROM payment_transactions WHERE empresa_id = ${(req as any).empresaId}`);
  res.json({ summary: summary.rows[0], transactions: rows.rows, ...BETA });
});

// ── Mercado Pago Marketplace no PDV (empresa como vendedora) ────────────────
// Same seller model as motoristas: the empresa connects its own Mercado Pago
// account via OAuth, charges are created with the empresa's token, and the
// GoTaxi commission (empresas.taxa_app, set in Super Admin) is collected via
// marketplace_fee. Method fees (payment_fees) are not part of the split.
const PDV_MODULE = "pdv";
const EMPRESA_OAUTH_STATE_PREFIX = "empresa";
const DEFAULT_EMPRESA_COMMISSION_PERCENT = 3;

function sharedOauthCallbackUrl() {
  // Must match the redirect URI registered in the Mercado Pago application (shared with motoristas).
  return `${publicApiBaseUrl()}/api/motorista-app/mercado-pago/callback`;
}
function empresaOauthEnvironment() { return process.env.MERCADO_PAGO_OAUTH_ENVIRONMENT === "sandbox" ? "sandbox" : "production"; }
function empresaOauthStateSecret() {
  if (!process.env.SESSION_SECRET) throw new Error("SESSION_SECRET is required for Mercado Pago OAuth");
  return process.env.SESSION_SECRET;
}
function signEmpresaOauthState(empresaId: number, nonce: string, environment: string, expiresAt: number) {
  const payload = `${EMPRESA_OAUTH_STATE_PREFIX}.${empresaId}.${nonce}.${environment}.${expiresAt}`;
  return `${payload}.${createHmac("sha256", empresaOauthStateSecret()).update(payload).digest("base64url")}`;
}
export function isEmpresaOauthState(value: string) {
  return value.startsWith(`${EMPRESA_OAUTH_STATE_PREFIX}.`);
}
function parseEmpresaOauthState(value: string) {
  const parts = value.split(".");
  if (parts.length !== 6 || parts[0] !== EMPRESA_OAUTH_STATE_PREFIX) return null;
  const [, id, nonce, environment, expiry, signature] = parts;
  const payload = `${EMPRESA_OAUTH_STATE_PREFIX}.${id}.${nonce}.${environment}.${expiry}`;
  const expected = createHmac("sha256", empresaOauthStateSecret()).update(payload).digest("base64url");
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  const empresaId = Number(id), expiresAt = Number(expiry);
  if (!Number.isInteger(empresaId) || empresaId <= 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !nonce || !["sandbox", "production"].includes(environment)) return null;
  return { empresaId, nonce, environment, expiresAt };
}

let empresaMercadoPagoSchemaReady: Promise<void> | null = null;
function ensureEmpresaMercadoPagoSchema() {
  empresaMercadoPagoSchemaReady ??= (async () => {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS empresa_mercado_pago_connections (
      id SERIAL PRIMARY KEY,
      empresa_id INTEGER NOT NULL UNIQUE,
      mercado_pago_user_id TEXT,
      encrypted_access_token TEXT,
      encrypted_refresh_token TEXT,
      expires_at TIMESTAMPTZ,
      scopes TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      oauth_environment TEXT NOT NULL DEFAULT 'production',
      revoked_at TIMESTAMPTZ,
      invalidated_at TIMESTAMPTZ,
      last_refresh_at TIMESTAMPTZ,
      last_error_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.execute(sql`CREATE TABLE IF NOT EXISTS empresa_mercado_pago_oauth_states (
      id SERIAL PRIMARY KEY,
      empresa_id INTEGER NOT NULL,
      nonce TEXT NOT NULL UNIQUE,
      oauth_environment TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.execute(sql`ALTER TABLE pedidos_pdv ADD COLUMN IF NOT EXISTS pagamento_status TEXT`);
  })().catch(error => { empresaMercadoPagoSchemaReady = null; throw error; });
  return empresaMercadoPagoSchemaReady;
}

async function invalidateEmpresaSellerConnection(empresaId: number, code: string) {
  await db.execute(sql`UPDATE empresa_mercado_pago_connections SET status = 'invalid', invalidated_at = NOW(),
    last_error_code = ${code}, updated_at = NOW() WHERE empresa_id = ${empresaId}`);
}
async function empresaSellerAccessToken(empresaId: number, expectedSellerUserId: string) {
  await ensureEmpresaMercadoPagoSchema();
  return db.transaction(async tx => {
    const rows = await tx.execute(sql`SELECT mercado_pago_user_id, encrypted_access_token, encrypted_refresh_token, expires_at, status
      FROM empresa_mercado_pago_connections WHERE empresa_id = ${empresaId} FOR UPDATE`);
    const connection = rows.rows[0] as any;
    if (!connection || connection.status !== "active" || !connection.encrypted_access_token) throw new Error("seller_mercado_pago_connection_required");
    if (!expectedSellerUserId || String(connection.mercado_pago_user_id) !== expectedSellerUserId) throw new Error("seller_connection_changed");
    if (new Date(connection.expires_at).getTime() > Date.now() + 120_000) return decryptToken(connection.encrypted_access_token);
    if (!connection.encrypted_refresh_token || !process.env.MERCADO_PAGO_CLIENT_ID || !process.env.MERCADO_PAGO_CLIENT_SECRET) throw new Error("seller_mercado_pago_connection_expired");
    const body = new URLSearchParams({ grant_type: "refresh_token", client_id: process.env.MERCADO_PAGO_CLIENT_ID, client_secret: process.env.MERCADO_PAGO_CLIENT_SECRET, refresh_token: decryptToken(connection.encrypted_refresh_token) });
    const response = await fetch("https://api.mercadopago.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const refreshed: any = await response.json().catch(() => ({}));
    if (!response.ok || !refreshed.access_token) {
      const definitive = response.status === 401 || response.status === 403 || ["invalid_grant", "invalid_token", "unauthorized"].includes(String(refreshed.error));
      if (definitive) {
        await tx.execute(sql`UPDATE empresa_mercado_pago_connections SET status = 'invalid', invalidated_at = NOW(), last_error_code = ${String(refreshed.error || response.status)}, updated_at = NOW() WHERE empresa_id = ${empresaId}`);
      }
      throw new Error(definitive ? "seller_mercado_pago_refresh_invalid" : "seller_mercado_pago_refresh_unavailable");
    }
    await tx.execute(sql`UPDATE empresa_mercado_pago_connections SET encrypted_access_token = ${encryptToken(refreshed.access_token)},
      encrypted_refresh_token = ${refreshed.refresh_token ? encryptToken(refreshed.refresh_token) : connection.encrypted_refresh_token},
      expires_at = ${new Date(Date.now() + Math.max(60, Number(refreshed.expires_in || 0)) * 1000)}, last_refresh_at = NOW(), updated_at = NOW() WHERE empresa_id = ${empresaId}`);
    if (refreshed.user_id !== undefined && String(refreshed.user_id) !== expectedSellerUserId) throw new Error("seller_connection_changed");
    return String(refreshed.access_token);
  });
}
async function hasPendingEmpresaMarketplacePayments(tx: any, empresaId: number, sellerUserId?: string) {
  const pending = await tx.execute(sql`SELECT id FROM payment_transactions
    WHERE module = ${PDV_MODULE} AND payment_source = 'mercado_pago' AND empresa_id = ${empresaId}
      AND (${sellerUserId || null}::text IS NULL OR metadata->>'sellerMercadoPagoUserId' = ${sellerUserId || null})
      AND status NOT IN ('approved', 'rejected', 'cancelled', 'canceled', 'refunded')
    LIMIT 1 FOR UPDATE`);
  return !!pending.rows[0];
}
async function empresaCommissionPercent(empresaId: number) {
  const rows = await db.execute(sql`SELECT taxa_app FROM empresas WHERE id = ${empresaId} LIMIT 1`);
  const raw = (rows.rows[0] as any)?.taxa_app;
  const value = raw === null || raw === undefined ? DEFAULT_EMPRESA_COMMISSION_PERCENT : Number(raw);
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : DEFAULT_EMPRESA_COMMISSION_PERCENT;
}
/** Mirrors a PDV payment outcome on the order and notifies connected PDV screens. */
async function syncPdvPedidoPayment(transactionId: number) {
  const rows = await db.execute(sql`SELECT empresa_id, reference_id, status, payment_source FROM payment_transactions WHERE id = ${transactionId} AND module = ${PDV_MODULE} LIMIT 1`);
  const transaction = rows.rows[0] as any;
  if (!transaction) return;
  await ensureEmpresaMercadoPagoSchema();
  const pagamentoStatus = paymentState(String(transaction.status), String(transaction.payment_source));
  const pedidoId = Number(transaction.reference_id);
  const empresaId = Number(transaction.empresa_id);
  await db.execute(sql`UPDATE pedidos_pdv SET pagamento_status = ${pagamentoStatus},
    forma_pagamento = CASE WHEN ${pagamentoStatus} = 'pago' THEN 'mercado_pago' ELSE forma_pagamento END,
    atualizado_em = NOW() WHERE id = ${pedidoId} AND empresa_id = ${empresaId}`);
  broadcastToEmpresa(empresaId, { event: "pagamento_atualizado", pedidoId, pagamentoStatus, transactionId });
}
function pdvPaymentResponse(row: any) {
  const metadata = (row.metadata || {}) as Record<string, any>;
  const pending = !TERMINAL_STATUSES.has(String(row.status));
  return {
    transactionId: Number(row.id),
    pedidoId: Number(row.reference_id),
    method: row.method === "link" ? "link" : "pix",
    status: String(row.status),
    paymentStatus: paymentState(String(row.status), String(row.payment_source)),
    amountCents: Number(row.gross_amount_cents),
    platformFeeCents: Number(row.platform_fee_cents),
    commissionPercent: Number(metadata.marketplaceCommissionPercent ?? 0),
    pix: pending && row.method === "pix" ? sanitizedPixData(metadata.pix) : null,
    paymentUrl: pending && row.method === "link" ? (row.init_point || row.sandbox_init_point || null) : null,
    failure: metadata.paymentFailure?.code ?? null,
    ...BETA,
  };
}
function normalizedProviderStatus(status: string) {
  if (status === "approved") return "approved";
  if (status === "in_process") return "processing";
  if (["rejected", "cancelled", "refunded"].includes(status)) return status;
  if (status === "charged_back") return "refunded";
  return "pending";
}

router.get("/pdv/mercado-pago/status", requirePartner, async (req, res) => {
  const empresaId = (req as any).empresaId as number;
  await ensureEmpresaMercadoPagoSchema();
  const found = await db.execute(sql`SELECT encrypted_refresh_token, expires_at, status
    FROM empresa_mercado_pago_connections WHERE empresa_id = ${empresaId} LIMIT 1`);
  const row = found.rows[0] as any;
  const active = row?.status === "active" && (!!row.encrypted_refresh_token || (!row.expires_at || new Date(row.expires_at).getTime() > Date.now()));
  res.json({
    connected: active,
    status: active ? "active" : (row?.status || "disconnected"),
    oauthConfigured: !!process.env.MERCADO_PAGO_CLIENT_ID && !!process.env.MERCADO_PAGO_CLIENT_SECRET,
    commissionPercent: await empresaCommissionPercent(empresaId),
    ...BETA,
  });
});
router.post("/pdv/mercado-pago/connect", requirePartner, async (req, res) => {
  const empresaId = (req as any).empresaId as number;
  const clientId = process.env.MERCADO_PAGO_CLIENT_ID;
  if (!clientId || !process.env.MERCADO_PAGO_CLIENT_SECRET) { res.status(503).json({ error: "mercado_pago_oauth_not_configured" }); return; }
  try {
    await ensureEmpresaMercadoPagoSchema();
    const environment = empresaOauthEnvironment(), nonce = randomBytes(32).toString("base64url"), expiresAt = Date.now() + 10 * 60_000;
    await db.execute(sql`DELETE FROM empresa_mercado_pago_oauth_states WHERE expires_at < NOW()`);
    await db.execute(sql`INSERT INTO empresa_mercado_pago_oauth_states (empresa_id, nonce, oauth_environment, expires_at)
      VALUES (${empresaId}, ${nonce}, ${environment}, ${new Date(expiresAt)})`);
    const authorizeUrl = new URL("https://auth.mercadopago.com/authorization");
    authorizeUrl.search = new URLSearchParams({ client_id: clientId, response_type: "code", platform_id: "mp", redirect_uri: sharedOauthCallbackUrl(), state: signEmpresaOauthState(empresaId, nonce, environment, expiresAt) }).toString();
    res.json({ authorizeUrl: authorizeUrl.toString() });
  } catch (err) { (req as any).log?.error({ err }, "Empresa Mercado Pago OAuth start failed"); res.status(500).json({ error: "mercado_pago_oauth_start_failed" }); }
});
router.post("/pdv/mercado-pago/disconnect", requirePartner, async (req, res) => {
  const empresaId = (req as any).empresaId as number;
  await ensureEmpresaMercadoPagoSchema();
  const disconnected = await db.transaction(async tx => {
    const connection = await tx.execute(sql`SELECT mercado_pago_user_id FROM empresa_mercado_pago_connections
      WHERE empresa_id = ${empresaId} AND status = 'active' FOR UPDATE`);
    const sellerUserId = String((connection.rows[0] as any)?.mercado_pago_user_id || "");
    if (sellerUserId && await hasPendingEmpresaMarketplacePayments(tx, empresaId, sellerUserId)) return false;
    await tx.execute(sql`UPDATE empresa_mercado_pago_connections SET status = 'disconnected', revoked_at = NOW(),
      encrypted_access_token = NULL, encrypted_refresh_token = NULL, updated_at = NOW() WHERE empresa_id = ${empresaId}`);
    return true;
  });
  if (!disconnected) {
    res.status(409).json({ error: "marketplace_payments_pending", message: "Há pagamentos Mercado Pago pendentes. Aguarde a conclusão ou reconciliação antes de desconectar." });
    return;
  }
  res.json({ disconnected: true });
});

function empresaConnectedHtml() {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mercado Pago conectado — GoTaxi PDV</title>
<style>body{font-family:system-ui,sans-serif;background:#f5f7fb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}main{background:#fff;border-radius:16px;padding:32px;max-width:420px;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.08)}h1{color:#009EE3;font-size:22px}p{color:#475569}</style></head>
<body><main><h1>Mercado Pago conectado</h1><p>A conta Mercado Pago da sua empresa foi conectada ao GoTaxi PDV. Você já pode fechar esta janela e voltar ao PDV.</p></main></body></html>`;
}
/** OAuth callback for empresas; shares the redirect URI registered for motoristas. */
export async function handleEmpresaOauthCallback(req: Request, res: Response) {
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const parsed = state ? parseEmpresaOauthState(state) : null;
  if (!code || !parsed) { res.status(400).send("Conexão Mercado Pago inválida ou expirada."); return; }
  try {
    await ensureEmpresaMercadoPagoSchema();
    const body = new URLSearchParams({ grant_type: "authorization_code", client_id: process.env.MERCADO_PAGO_CLIENT_ID || "", client_secret: process.env.MERCADO_PAGO_CLIENT_SECRET || "", code, redirect_uri: sharedOauthCallbackUrl() });
    const response = await fetch("https://api.mercadopago.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const token: any = await response.json().catch(() => ({}));
    if (!response.ok || !token.access_token || !token.user_id) throw new Error(String(token.error || "oauth_exchange_failed"));
    const expiresAt = new Date(Date.now() + Math.max(60, Number(token.expires_in || 0)) * 1000);
    const connected = await db.transaction(async tx => {
      const stateConsumed = await tx.execute(sql`UPDATE empresa_mercado_pago_oauth_states SET consumed_at = NOW()
        WHERE empresa_id = ${parsed.empresaId} AND nonce = ${parsed.nonce} AND oauth_environment = ${parsed.environment}
          AND expires_at > NOW() AND consumed_at IS NULL RETURNING id`);
      if (!stateConsumed.rows[0]) return "state_invalid";
      const previous = await tx.execute(sql`SELECT mercado_pago_user_id FROM empresa_mercado_pago_connections
        WHERE empresa_id = ${parsed.empresaId} FOR UPDATE`);
      const previousSeller = String((previous.rows[0] as any)?.mercado_pago_user_id || "");
      if (previousSeller && previousSeller !== String(token.user_id) &&
        await hasPendingEmpresaMarketplacePayments(tx, parsed.empresaId, previousSeller)) {
        throw new Error("marketplace_payments_pending");
      }
      await tx.execute(sql`INSERT INTO empresa_mercado_pago_connections
        (empresa_id, mercado_pago_user_id, encrypted_access_token, encrypted_refresh_token, expires_at, scopes, status, oauth_environment, revoked_at, invalidated_at, last_error_code, updated_at)
        VALUES (${parsed.empresaId}, ${String(token.user_id)}, ${encryptToken(token.access_token)}, ${token.refresh_token ? encryptToken(token.refresh_token) : null}, ${expiresAt}, ${String(token.scope || "")}, 'active', ${parsed.environment}, NULL, NULL, NULL, NOW())
        ON CONFLICT (empresa_id) DO UPDATE SET mercado_pago_user_id = EXCLUDED.mercado_pago_user_id, encrypted_access_token = EXCLUDED.encrypted_access_token, encrypted_refresh_token = EXCLUDED.encrypted_refresh_token, expires_at = EXCLUDED.expires_at, scopes = EXCLUDED.scopes, status = 'active', oauth_environment = EXCLUDED.oauth_environment, revoked_at = NULL, invalidated_at = NULL, last_error_code = NULL, updated_at = NOW()`);
      return "connected";
    });
    if (connected === "state_invalid") { res.status(400).send("Conexão Mercado Pago já utilizada ou expirada."); return; }
    res.type("html").send(empresaConnectedHtml());
  } catch (err) {
    if (err instanceof Error && err.message === "marketplace_payments_pending") {
      res.status(409).type("html").send("<!doctype html><title>GoTaxi</title><p>Não é possível trocar a conta Mercado Pago enquanto há pagamentos pendentes. Aguarde a conclusão ou reconciliação e tente novamente.</p>");
      return;
    }
    (req as any).log?.error({ err }, "Empresa Mercado Pago OAuth callback failed");
    res.status(502).send("Não foi possível conectar o Mercado Pago. Tente novamente.");
  }
}

router.post("/pdv/pedidos/:pedidoId/charge", requirePartner, async (req, res) => {
  const empresaId = (req as any).empresaId as number;
  const pedidoId = Number(req.params.pedidoId);
  const method = req.body?.method === "pix" || req.body?.method === "link" ? req.body.method as "pix" | "link" : null;
  if (!Number.isInteger(pedidoId) || pedidoId <= 0 || !method) { res.status(400).json({ error: "invalid_charge_request" }); return; }
  await ensureEmpresaMercadoPagoSchema();
  const partnerConfig = await db.execute(sql`SELECT enabled FROM empresa_mercado_pago_configs WHERE empresa_id = ${empresaId} LIMIT 1`);
  if (partnerConfig.rows[0] && !(partnerConfig.rows[0] as any).enabled) {
    res.status(409).json({ error: "mercado_pago_disabled", message: "Ative o Mercado Pago em Configurações → Integração Mercado Pago." }); return;
  }
  const pedidos = await db.execute(sql`SELECT id, total, status FROM pedidos_pdv WHERE id = ${pedidoId} AND empresa_id = ${empresaId} LIMIT 1`);
  const pedido = pedidos.rows[0] as any;
  if (!pedido) { res.status(404).json({ error: "pedido_not_found" }); return; }
  if (String(pedido.status) === "cancelado") { res.status(409).json({ error: "pedido_cancelado" }); return; }
  const amountCents = Math.round(Number(pedido.total) * 100);
  if (!Number.isInteger(amountCents) || amountCents <= 0) { res.status(400).json({ error: "invalid_amount" }); return; }
  const connections = await db.execute(sql`SELECT mercado_pago_user_id FROM empresa_mercado_pago_connections
    WHERE empresa_id = ${empresaId} AND status = 'active' LIMIT 1`);
  const sellerUserId = String((connections.rows[0] as any)?.mercado_pago_user_id || "");
  if (!sellerUserId) {
    res.status(409).json({ error: "seller_mercado_pago_connection_required", message: "Conecte a conta Mercado Pago da empresa em Configurações → Integração Mercado Pago." }); return;
  }
  const commissionPercent = await empresaCommissionPercent(empresaId);
  const feeCents = Math.min(amountCents, Math.round(amountCents * commissionPercent / 100));
  const metadata = { empresaId, sellerMercadoPagoUserId: sellerUserId, marketplaceCommissionPercent: commissionPercent, marketplaceFeeCents: feeCents };
  const externalReference = `pdv-${pedidoId}-${randomUUID()}`;
  const idempotencyKey = randomUUID();
  let staged: { row?: any; reuse?: boolean; conflict?: string };
  try {
    staged = await db.transaction(async tx => {
      const previous = await tx.execute(sql`SELECT * FROM payment_transactions WHERE module = ${PDV_MODULE} AND reference_id = ${String(pedidoId)} FOR UPDATE`);
      const current = previous.rows[0] as any;
      if (current) {
        if (Number(current.empresa_id) !== empresaId) return { conflict: "payment_intent_already_exists" };
        if (current.status === "approved") return { row: current, reuse: true };
        if (["pending", "processing"].includes(String(current.status))) {
          return current.method === method ? { row: current, reuse: true } : { conflict: "payment_pending_other_method" };
        }
        const reset = await tx.execute(sql`UPDATE payment_transactions SET status = 'pending', method = ${method},
          gross_amount_cents = ${amountCents}, platform_fee_cents = ${feeCents},
          provider_preference_id = NULL, provider_payment_id = NULL, provider_order_id = NULL,
          init_point = NULL, sandbox_init_point = NULL,
          external_reference = ${externalReference}, idempotency_key = ${idempotencyKey},
          metadata = ${JSON.stringify(metadata)}::jsonb, updated_at = NOW()
          WHERE id = ${current.id} RETURNING *`);
        return { row: reset.rows[0], reuse: false };
      }
      const inserted = await tx.execute(sql`INSERT INTO payment_transactions (empresa_id, module, reference_id, payment_source, method, status, gross_amount_cents, platform_fee_cents, external_reference, idempotency_key, metadata)
        VALUES (${empresaId}, ${PDV_MODULE}, ${String(pedidoId)}, 'mercado_pago', ${method}, 'pending', ${amountCents}, ${feeCents}, ${externalReference}, ${idempotencyKey}, ${JSON.stringify(metadata)}::jsonb) RETURNING *`);
      return { row: inserted.rows[0], reuse: false };
    });
  } catch (err) {
    (req as any).log?.error({ err: err instanceof Error ? err.message : "unknown" }, "PDV payment staging failed");
    res.status(500).json({ error: "payment_staging_failed" }); return;
  }
  if (staged.conflict) {
    res.status(409).json({ error: staged.conflict, message: staged.conflict === "payment_pending_other_method" ? "Já existe uma cobrança pendente deste pedido com outra forma de pagamento." : undefined }); return;
  }
  const row = staged.row as any;
  if (staged.reuse) { res.json(pdvPaymentResponse(row)); return; }
  const notificationUrl = `${publicApiBaseUrl()}/api/payments/webhook/mercado-pago?pdv_tx=${row.id}`;
  const description = `Pedido PDV #${pedidoId}`;
  try {
    const token = await empresaSellerAccessToken(empresaId, sellerUserId);
    if (method === "pix") {
      const payment = await mp("/v1/payments", token, {
        method: "POST",
        headers: { "X-Idempotency-Key": String(row.idempotency_key) },
        body: JSON.stringify({
          transaction_amount: amountCents / 100,
          description,
          external_reference: row.external_reference,
          notification_url: notificationUrl,
          payment_method_id: "pix",
          payer: { email: `pdv-${empresaId}-${pedidoId}@clientes.gotaxi.app` },
          application_fee: feeCents / 100,
          additional_info: { items: [{ id: `pdv-${pedidoId}`, title: description, description: `Pedido #${pedidoId} no app GoTaxi`, category_id: "services", quantity: 1, unit_price: amountCents / 100 }] },
          metadata: { transaction_id: row.id, empresa_id: empresaId, pedido_id: pedidoId },
        }),
      });
      const status = normalizedProviderStatus(String(payment.status));
      const pix = sanitizedPixData(payment.point_of_interaction?.transaction_data);
      const updated = await db.execute(sql`UPDATE payment_transactions SET provider_payment_id = ${String(payment.id)}, status = ${status},
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(pix ? { pix, mercadoPagoTransactionId: String(payment.id) } : { mercadoPagoTransactionId: String(payment.id) })}::jsonb,
        updated_at = NOW() WHERE id = ${row.id} RETURNING *`);
      await syncPdvPedidoPayment(Number(row.id));
      res.status(201).json(pdvPaymentResponse(updated.rows[0])); return;
    }
    const preference = await mp("/checkout/preferences", token, {
      method: "POST",
      headers: { "X-Idempotency-Key": String(row.idempotency_key) },
      body: JSON.stringify({
        items: [{ id: String(pedidoId), title: description, description: `Pedido #${pedidoId} no app GoTaxi`, category_id: "services", quantity: 1, unit_price: amountCents / 100, currency_id: "BRL" }],
        external_reference: row.external_reference,
        notification_url: notificationUrl,
        marketplace_fee: feeCents / 100,
        metadata: { transaction_id: row.id, empresa_id: empresaId, pedido_id: pedidoId },
      }),
    });
    const updated = await db.execute(sql`UPDATE payment_transactions SET provider_preference_id = ${String(preference.id ?? "") || null},
      init_point = ${typeof preference.init_point === "string" ? preference.init_point : null},
      sandbox_init_point = ${typeof preference.sandbox_init_point === "string" ? preference.sandbox_init_point : null},
      updated_at = NOW() WHERE id = ${row.id} RETURNING *`);
    await syncPdvPedidoPayment(Number(row.id));
    res.status(201).json(pdvPaymentResponse(updated.rows[0]));
  } catch (error) {
    if (error instanceof MercadoPagoApiError && (error.status === 401 || error.status === 403)) {
      await invalidateEmpresaSellerConnection(empresaId, error.providerCode || String(error.status));
    }
    const failure = {
      provider: "mercado_pago",
      httpStatus: error instanceof MercadoPagoApiError ? error.status : null,
      code: error instanceof MercadoPagoApiError ? (error.providerCode || "provider_error") : (error instanceof Error ? error.message : "unknown"),
    };
    await db.execute(sql`UPDATE payment_transactions SET status = 'cancelled',
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: failure })}::jsonb,
      updated_at = NOW() WHERE id = ${row.id} AND status = 'pending'`);
    (req as any).log?.error({ err: error instanceof Error ? error.message : "unknown", failure }, "PDV Mercado Pago charge failed");
    res.status(502).json({ error: "mercado_pago_charge_failed", code: failure.code, message: "Não foi possível gerar a cobrança no Mercado Pago. Tente novamente." });
  }
});

router.get("/pdv/pedidos/:pedidoId/payment", requirePartner, async (req, res) => {
  const empresaId = (req as any).empresaId as number;
  const pedidoId = Number(req.params.pedidoId);
  if (!Number.isInteger(pedidoId) || pedidoId <= 0) { res.status(400).json({ error: "invalid_pedido_id" }); return; }
  const rows = await db.execute(sql`SELECT * FROM payment_transactions WHERE module = ${PDV_MODULE} AND reference_id = ${String(pedidoId)} AND empresa_id = ${empresaId} LIMIT 1`);
  let row = rows.rows[0] as any;
  if (!row) { res.status(404).json({ error: "payment_not_found" }); return; }
  const metadata = (row.metadata || {}) as Record<string, any>;
  if (!TERMINAL_STATUSES.has(String(row.status)) && metadata.sellerMercadoPagoUserId) {
    try {
      const token = await empresaSellerAccessToken(empresaId, String(metadata.sellerMercadoPagoUserId));
      let payment: any = null;
      if (row.provider_payment_id && row.method !== "link") {
        payment = await mp(`/v1/payments/${encodeURIComponent(String(row.provider_payment_id))}`, token);
      } else {
        const search = await mp(`/v1/payments/search?external_reference=${encodeURIComponent(String(row.external_reference))}&sort=date_created&criteria=desc`, token);
        const results = Array.isArray(search?.results) ? search.results : [];
        payment = results.find((p: any) => p?.status === "approved") ?? results[0] ?? null;
      }
      if (payment && String(payment.external_reference ?? "") === String(row.external_reference) &&
        Math.round(Number(payment.transaction_amount) * 100) === Number(row.gross_amount_cents)) {
        const providerStatus = normalizedProviderStatus(String(payment.status));
        const status = row.method === "link" && providerStatus === "rejected" ? "pending" : providerStatus;
        if (status !== row.status) {
          const updated = await db.execute(sql`UPDATE payment_transactions SET status = ${status},
            provider_payment_id = ${String(payment.id)},
            metadata = CASE WHEN ${TERMINAL_STATUSES.has(status)} THEN COALESCE(metadata, '{}'::jsonb) - 'pix' ELSE metadata END,
            updated_at = NOW() WHERE id = ${row.id} AND status IN ('pending', 'processing') RETURNING *`);
          if (updated.rows[0]) { row = updated.rows[0]; await syncPdvPedidoPayment(Number(row.id)); }
        }
      }
    } catch (error) {
      (req as any).log?.warn({ err: error instanceof Error ? error.message : "unknown" }, "PDV payment reconciliation failed");
    }
  }
  res.json(pdvPaymentResponse(row));
});

// ── Pagamento pelo app nos módulos de parceiros (Alimentação, E-commerce, Serviços, Tur Viagens) ──
// Cartão salvo e Carteira: cobrados na conta GoTaxi, cobrança na hora e repasse manual ao parceiro.
// Pix: cobrado direto na conta Mercado Pago do parceiro, com a comissão da GoTaxi como application_fee.
export const PARTNER_PAYMENT_MODULES = ["food", "ecommerce", "servicos", "passagens"] as const;
type PartnerModule = typeof PARTNER_PAYMENT_MODULES[number];
export function isPartnerPaymentModule(module: unknown): module is PartnerModule {
  return typeof module === "string" && (PARTNER_PAYMENT_MODULES as readonly string[]).includes(module);
}
const PARTNER_LABELS: Record<PartnerModule, string> = { food: "Pedido Alimentação", ecommerce: "Pedido E-commerce", servicos: "Agendamento", passagens: "Passagem" };

let partnerPaymentSchemaReady: Promise<void> | null = null;
export function ensurePartnerPaymentSchema() {
  partnerPaymentSchemaReady ??= (async () => {
    for (const statement of [
      sql`ALTER TABLE pedidos_pdv ADD COLUMN IF NOT EXISTS customer_id INTEGER`,
      sql`ALTER TABLE pedidos_pdv ADD COLUMN IF NOT EXISTS pagamento_status TEXT`,
      sql`ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS customer_id INTEGER`,
      sql`ALTER TABLE agendamentos ADD COLUMN IF NOT EXISTS pagamento_status TEXT`,
      sql`ALTER TABLE viagens_passagens ADD COLUMN IF NOT EXISTS pagamento_status TEXT`,
    ]) await db.execute(statement).catch(error => console.error("[pagamento parceiro] schema", error instanceof Error ? error.message : error));
  })();
  return partnerPaymentSchemaReady;
}

/** Grava o cliente logado no pedido e marca o pagamento pelo app como pendente. */
export async function registrarPedidoParceiro(module: PartnerModule, referenceId: number, req: Request) {
  const customerId = customerIdFromRequest(req);
  const source = req.body?.payment_source;
  const appPayment = source === "mercado_pago" || source === "wallet";
  if (!customerId && !appPayment) return;
  await ensurePartnerPaymentSchema();
  const status = appPayment ? "pendente" : null;
  if (module === "food" || module === "ecommerce") {
    await db.execute(sql`UPDATE pedidos_pdv SET customer_id = COALESCE(${customerId}, customer_id),
      pagamento_status = COALESCE(${status}, pagamento_status) WHERE id = ${referenceId}`);
  } else if (module === "servicos") {
    await db.execute(sql`UPDATE agendamentos SET customer_id = COALESCE(${customerId}, customer_id),
      pagamento_status = COALESCE(${status}, pagamento_status) WHERE id = ${referenceId}`);
  } else if (status) {
    await db.execute(sql`UPDATE viagens_passagens SET pagamento_status = ${status} WHERE id = ${referenceId}`);
  }
}

async function partnerOrder(module: PartnerModule, referenceId: number) {
  const rows = module === "food" || module === "ecommerce"
    ? await db.execute(sql`SELECT empresa_id, customer_id, status, total AS amount FROM pedidos_pdv WHERE id = ${referenceId} AND modulo = ${module} LIMIT 1`)
    : module === "servicos"
      ? await db.execute(sql`SELECT a.empresa_id, a.customer_id, a.status, COALESCE(c.preco, a.valor) AS amount
          FROM agendamentos a LEFT JOIN servicos_catalogo c ON c.id = a.catalogo_id AND c.empresa_id = a.empresa_id WHERE a.id = ${referenceId} LIMIT 1`)
      : await db.execute(sql`SELECT vp.empresa_id, vp.usuario_id AS customer_id, vp.status, COALESCE(vh.preco, vp.valor) AS amount
          FROM viagens_passagens vp LEFT JOIN viagens_horarios vh ON vh.id = vp.horario_id WHERE vp.id = ${referenceId} LIMIT 1`);
  const row = rows.rows[0] as any;
  const amountCents = Math.round(Number(row?.amount) * 100);
  if (!row || !Number.isInteger(amountCents) || amountCents <= 0) return null;
  return { empresaId: Number(row.empresa_id), customerId: Number(row.customer_id) || null, status: String(row.status ?? ""), amountCents };
}

/** Reflete o resultado do pagamento no pedido. Recusado cancela o pedido para o parceiro não preparar. */
export async function syncPartnerOrderPayment(transactionId: number) {
  const rows = await db.execute(sql`SELECT module, reference_id, empresa_id, status, payment_source, method FROM payment_transactions WHERE id = ${transactionId} LIMIT 1`);
  const tx = rows.rows[0] as any;
  if (!tx || !isPartnerPaymentModule(tx.module)) return;
  await ensurePartnerPaymentSchema();
  const pagamentoStatus = paymentState(String(tx.status), String(tx.payment_source));
  const failed = pagamentoStatus === "rejeitado";
  const id = Number(tx.reference_id);
  const forma = tx.payment_source === "wallet" ? "carteira_gotaxi" : "mercado_pago";
  if (tx.module === "food" || tx.module === "ecommerce") {
    await db.execute(sql`UPDATE pedidos_pdv SET pagamento_status = ${pagamentoStatus},
      forma_pagamento = CASE WHEN ${pagamentoStatus} = 'pago' THEN ${forma} ELSE forma_pagamento END,
      status = CASE WHEN ${failed} AND status IN ('novo', 'pendente') THEN 'cancelado' ELSE status END,
      atualizado_em = NOW() WHERE id = ${id}`);
    broadcastToEmpresa(Number(tx.empresa_id), { event: "pagamento_atualizado", pedidoId: id, pagamentoStatus, transactionId });
  } else if (tx.module === "servicos") {
    await db.execute(sql`UPDATE agendamentos SET pagamento_status = ${pagamentoStatus},
      metodo_pagamento = CASE WHEN ${pagamentoStatus} = 'pago' THEN ${forma} ELSE metodo_pagamento END,
      status = CASE WHEN ${failed} AND status = 'agendado' THEN 'cancelado' ELSE status END WHERE id = ${id}`);
  } else {
    await db.execute(sql`UPDATE viagens_passagens SET pagamento_status = ${pagamentoStatus},
      forma_pagamento = CASE WHEN ${pagamentoStatus} = 'pago' THEN ${forma} ELSE forma_pagamento END WHERE id = ${id}`);
    if (failed) {
      // Só quem efetivamente muda de confirmado para cancelado devolve a vaga (checkout e webhook podem chegar juntos).
      const cancelled = await db.execute(sql`UPDATE viagens_passagens SET status = 'cancelado' WHERE id = ${id} AND status = 'confirmado' RETURNING horario_id`);
      const row = cancelled.rows[0] as any;
      if (row?.horario_id) await db.execute(sql`UPDATE viagens_horarios SET vagas_ocupadas = GREATEST(0, vagas_ocupadas - 1) WHERE id = ${row.horario_id}`);
    }
  }
}

function partnerCheckoutResponse(row: any, message?: string) {
  const metadata = (row.metadata || {}) as Record<string, any>;
  const pending = !TERMINAL_STATUSES.has(String(row.status));
  return {
    transactionId: Number(row.id),
    status: row.status === "approved" ? "approved" : ["rejected", "cancelled", "refunded"].includes(String(row.status)) ? "rejected" : "pending",
    paymentStatus: paymentState(String(row.status), String(row.payment_source)),
    pix: pending && row.method === "pix" ? sanitizedPixData(metadata.pix) : null,
    ...(message ? { message } : {}),
    ...BETA,
  };
}

async function partnerCheckout(req: Request, res: Response, input: {
  module: PartnerModule; referenceId: number; paymentSource: "mercado_pago" | "wallet"; method: Method;
  paymentToken?: string; deviceId?: string; deviceStatus: string;
}) {
  const { module, referenceId, paymentSource, method } = input;
  const customerId = Number((req as any).customerId);
  if ((paymentSource === "wallet") !== (method === "wallet")) { res.status(400).json({ error: "invalid_checkout_request" }); return; }
  await ensureServicePaymentSchema();
  await ensurePartnerPaymentSchema();
  const order = await partnerOrder(module, referenceId);
  if (!order) { res.status(404).json({ error: "authoritative_order_not_found", message: "Pedido não encontrado." }); return; }
  if (order.customerId !== customerId) { res.status(403).json({ error: "service_not_owned_by_customer", message: "Este pedido não pertence à sua conta." }); return; }
  if (["cancelado", "cancelada"].includes(order.status)) { res.status(409).json({ error: "order_cancelled", message: "Este pedido foi cancelado." }); return; }
  if (method === "wallet" && !(await carteiraServicosAtiva())) { res.status(409).json({ error: "wallet_disabled", message: "A Carteira está desativada no momento." }); return; }
  if (method !== "wallet") {
    const configs = await db.execute(sql`SELECT enabled FROM empresa_mercado_pago_configs WHERE empresa_id = ${order.empresaId} LIMIT 1`);
    const partnerConfig = configs.rows[0] as any;
    if (partnerConfig && !partnerConfig.enabled) { res.status(409).json({ error: "partner_mercado_pago_disabled", message: "Este parceiro não aceita pagamento pelo Mercado Pago." }); return; }
  }

  const commissionPercent = await empresaCommissionPercent(order.empresaId);
  const appCents = Math.min(order.amountCents, Math.round(order.amountCents * commissionPercent / 100));
  const mercadoPagoCents = Math.min(order.amountCents - appCents, Math.round(order.amountCents * taxaMercadoPagoPct(paymentSource, method) / 100));
  const attempt = randomUUID();
  const externalReference = `partner-${module}-${referenceId}-${attempt}`;
  const title = `${PARTNER_LABELS[module]} #${referenceId}`;

  let metadata: Record<string, unknown> = { empresaId: order.empresaId, marketplaceCommissionPercent: commissionPercent, appFeeCents: appCents };
  let sellerUserId = "";
  if (method === "pix") {
    await ensureEmpresaMercadoPagoSchema();
    const connections = await db.execute(sql`SELECT mercado_pago_user_id FROM empresa_mercado_pago_connections WHERE empresa_id = ${order.empresaId} AND status = 'active' LIMIT 1`);
    sellerUserId = String((connections.rows[0] as any)?.mercado_pago_user_id || "");
    if (!sellerUserId) { res.status(409).json({ error: "partner_pix_unavailable", message: "Este parceiro ainda não recebe Pix pelo app. Escolha outra forma de pagamento." }); return; }
    metadata = { ...metadata, chargeAccount: "parceiro", sellerMercadoPagoUserId: sellerUserId, marketplaceFeeCents: appCents, payerEmail: `cliente-${customerId}@clientes.gotaxi.app` };
  } else {
    metadata = { ...metadata, chargeAccount: "gotaxi", mercadoPagoFeeCents: mercadoPagoCents, parceiroCents: order.amountCents - appCents - mercadoPagoCents };
  }
  if (method === "card") {
    if (typeof input.paymentToken !== "string" || input.paymentToken.length < 8 || input.paymentToken.length > 512) { res.status(400).json({ error: "invalid_payment_token" }); return; }
    const cardRows = await db.execute(sql`SELECT mercado_pago_customer_id, mercado_pago_card_id FROM customer_mercado_pago_cards WHERE customer_id = ${customerId} LIMIT 1`);
    const card = cardRows.rows[0] as any;
    if (!card?.mercado_pago_customer_id || !card?.mercado_pago_card_id) { res.status(409).json({ error: "saved_card_required", message: "Cadastre um cartão em Perfil > Pagamento antes de continuar." }); return; }
    const payerRows = await db.execute(sql`SELECT nome, telefone, criado_em FROM usuarios WHERE id = ${customerId} LIMIT 1`);
    const payer = payerRows.rows[0] as any;
    const [firstName, ...lastNames] = String(payer?.nome ?? "").trim().split(/\s+/);
    const phone = String(payer?.telefone ?? "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
    metadata = {
      ...metadata,
      payerEmail: `cliente-${customerId}@clientes.gotaxi.app`,
      mercadoPagoCustomerId: String(card.mercado_pago_customer_id),
      mercadoPagoCardId: String(card.mercado_pago_card_id),
      ...(firstName ? { payerFirstName: firstName.slice(0, 100) } : {}),
      ...(lastNames.length ? { payerLastName: lastNames.join(" ").slice(0, 100) } : {}),
      ...(/^\d{10,11}$/.test(phone) ? { payerPhone: phone } : {}),
      ...(payer?.criado_em ? { payerSince: new Date(payer.criado_em).toISOString() } : {}),
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      deviceStatus: input.deviceStatus,
    };
  } else if (input.paymentToken !== undefined) {
    res.status(400).json({ error: "payment_token_only_supported_for_card" }); return;
  }

  // Uma transação por pedido. Recusada ou cancelada pode ser tentada de novo; pendente ou aprovada é reaproveitada.
  const staged = await db.transaction(async tx => {
    const previous = await tx.execute(sql`SELECT * FROM payment_transactions WHERE module = ${module} AND reference_id = ${String(referenceId)} FOR UPDATE`);
    const current = previous.rows[0] as any;
    if (current && (Number(current.customer_id) !== customerId)) return { conflict: "payment_intent_already_exists" };
    if (current && !["rejected", "cancelled"].includes(String(current.status))) return { row: current, reuse: true };
    if (method === "wallet") {
      await tx.execute(sql`INSERT INTO customer_wallet_accounts (customer_id, balance_cents) VALUES (${customerId}, 0) ON CONFLICT (customer_id) DO NOTHING`);
      const accounts = await tx.execute(sql`SELECT id, balance_cents FROM customer_wallet_accounts WHERE customer_id = ${customerId} FOR UPDATE`);
      const account = accounts.rows[0] as any;
      if (Number(account.balance_cents) < order.amountCents) return { conflict: "insufficient_wallet_balance" };
    }
    const status = method === "wallet" ? "approved" : "processing";
    const saved = current
      ? await tx.execute(sql`UPDATE payment_transactions SET payment_source = ${paymentSource}, method = ${method}, status = ${status},
          gross_amount_cents = ${order.amountCents}, platform_fee_cents = ${appCents}, provider_payment_id = NULL, provider_order_id = NULL,
          external_reference = ${externalReference}, idempotency_key = ${attempt}, encrypted_payment_token = NULL,
          metadata = ${JSON.stringify(metadata)}::jsonb, updated_at = NOW() WHERE id = ${current.id} RETURNING *`)
      : await tx.execute(sql`INSERT INTO payment_transactions (empresa_id, customer_id, module, reference_id, payment_source, method, status, gross_amount_cents, platform_fee_cents, external_reference, idempotency_key, metadata)
          VALUES (${order.empresaId}, ${customerId}, ${module}, ${String(referenceId)}, ${paymentSource}, ${method}, ${status}, ${order.amountCents}, ${appCents}, ${externalReference}, ${attempt}, ${JSON.stringify(metadata)}::jsonb) RETURNING *`);
    const row = saved.rows[0] as any;
    if (method === "wallet") {
      const accounts = await tx.execute(sql`SELECT id, balance_cents FROM customer_wallet_accounts WHERE customer_id = ${customerId} FOR UPDATE`);
      const account = accounts.rows[0] as any;
      const balance = Number(account.balance_cents) - order.amountCents;
      await tx.execute(sql`UPDATE customer_wallet_accounts SET balance_cents = ${balance}, updated_at = NOW() WHERE id = ${account.id}`);
      await tx.execute(sql`INSERT INTO customer_wallet_ledger
        (wallet_account_id, customer_id, transaction_id, direction, amount_cents, balance_after_cents, idempotency_key, description)
        VALUES (${account.id}, ${customerId}, ${row.id}, 'debit', ${order.amountCents}, ${balance}, ${`debit:parceiro:${row.id}:${attempt}`}, ${`Pagamento ${title}`})`);
    }
    return { row, reuse: false };
  });
  if (staged.conflict === "insufficient_wallet_balance") {
    res.status(409).json({ error: "insufficient_wallet_balance", message: "Saldo da Carteira insuficiente para este pedido." }); return;
  }
  if (staged.conflict) { res.status(409).json({ error: staged.conflict, message: "Já existe um pagamento para este pedido." }); return; }
  const row = staged.row as any;
  if (staged.reuse || method === "wallet") {
    if (method === "wallet") await syncPartnerOrderPayment(Number(row.id));
    res.status(staged.reuse ? 200 : 201).json(partnerCheckoutResponse(row)); return;
  }

  const payload: Record<string, unknown> = {
    transaction_amount: order.amountCents / 100,
    description: title,
    external_reference: externalReference,
    notification_url: `${publicApiBaseUrl()}/api/payments/webhook/mercado-pago`,
    metadata: { transaction_id: row.id, empresa_id: order.empresaId },
    additional_info: { items: [{ id: `${module}-${referenceId}`, title, description: `${title} no app GoTaxi`, category_id: "services", quantity: 1, unit_price: order.amountCents / 100 }] },
  };
  let token = "";
  try {
    if (method === "pix") {
      token = await empresaSellerAccessToken(order.empresaId, sellerUserId);
      payload.payment_method_id = "pix";
      payload.payer = { email: String(metadata.payerEmail) };
      payload.application_fee = appCents / 100;
    } else {
      token = await globalAccessToken();
      if (!token) throw new Error("mercado_pago_not_configured");
      payload.token = input.paymentToken;
      payload.installments = 1;
      payload.payer = { type: "customer", id: String(metadata.mercadoPagoCustomerId), email: String(metadata.payerEmail) };
      payload.additional_info = { ...(payload.additional_info as object), payer: antifraudPayer(metadata) };
    }
    const payment = await mp("/v1/payments", token, {
      method: "POST",
      headers: { "X-Idempotency-Key": attempt, ...(method === "card" && input.deviceId ? { "X-meli-session-id": input.deviceId } : {}) },
      body: JSON.stringify(payload),
    });
    const status = normalizedProviderStatus(String(payment.status));
    const pix = sanitizedPixData(payment.point_of_interaction?.transaction_data);
    const failure = status === "rejected" ? { code: "provider_rejected", providerCode: String(payment.status_detail ?? "") } : null;
    const updated = await db.execute(sql`UPDATE payment_transactions SET provider_payment_id = ${String(payment.id)}, status = ${status},
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ mercadoPagoTransactionId: String(payment.id), ...(pix && status === "pending" ? { pix } : {}), ...(failure ? { paymentFailure: failure } : {}) })}::jsonb,
      updated_at = NOW() WHERE id = ${row.id} RETURNING *`);
    if (failure) console.error(`[pagamento ${module} #${referenceId}] ${method} recusado:`, JSON.stringify(failure));
    await syncPartnerOrderPayment(Number(row.id));
    res.status(201).json(partnerCheckoutResponse(updated.rows[0], failure ? "O pagamento não foi autorizado. O pedido foi cancelado." : undefined));
  } catch (error) {
    const details = mercadoPagoFailure(error);
    console.error(`[pagamento ${module} #${referenceId}] ${method} falhou:`, JSON.stringify(details));
    const definitive = !(error instanceof MercadoPagoApiError) || error.status < 500;
    if (method === "pix" && error instanceof MercadoPagoApiError && (error.status === 401 || error.status === 403)) {
      await invalidateEmpresaSellerConnection(order.empresaId, error.providerCode || String(error.status));
    }
    // Erro 5xx ou de rede é indeterminado: fica em processamento e o webhook confirma pelo external_reference.
    await db.execute(sql`UPDATE payment_transactions SET status = ${definitive ? "rejected" : "processing"},
      metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ paymentFailure: details })}::jsonb,
      updated_at = NOW() WHERE id = ${row.id} AND status = 'processing'`);
    if (definitive) await syncPartnerOrderPayment(Number(row.id));
    res.status(502).json({ error: "mercado_pago_charge_failed", code: details.code,
      message: definitive ? "O Mercado Pago não aceitou o pagamento. O pedido foi cancelado." : "O Mercado Pago não respondeu. Aguarde alguns minutos antes de tentar de novo." });
  }
}

export default router;
