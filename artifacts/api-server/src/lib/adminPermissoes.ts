import type { Request } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export type NivelAcesso = "ver" | "alterar";
export type Permissoes = Record<string, NivelAcesso>;

/** Áreas do Admin que o Super Admin pode liberar para funcionários. */
export const AREAS_ADMIN = [
  "dashboard", "usuarios", "parceiros", "alimentacao", "motoristas", "entregas", "delivery",
  "ecommerce", "tur", "servicos", "afiliados", "sos", "suporte", "tracking", "push",
] as const;

type Regra = {
  re: RegExp;
  metodo?: string;
  /** Áreas com acesso: GET precisa de "ver"; os demais métodos precisam de "alterar". */
  areas?: string[];
  /** Áreas com acesso só de leitura (GET), mesmo com "alterar". */
  leitura?: string[];
  /** A rota só consulta, então "ver" basta em qualquer método. */
  consulta?: boolean;
  livre?: boolean;
};

// Caminhos depois de /api. A primeira regra que casar vale. Sem regra = só Super Admin.
const REGRAS: Regra[] = [
  { re: /^\/admin\/me$/, livre: true },
  { re: /^\/admin\/(stats|dashboard)(\/|$)/, areas: ["dashboard"] },
  { re: /^\/admin\/usuarios(\/|$)/, areas: ["usuarios"] },
  { re: /^\/admin\/empresas\/[^/]+\/modulos$/ },
  { re: /^\/admin\/empresas(\/|$)/, areas: ["parceiros"], leitura: ["usuarios", "motoristas", "servicos"] },
  { re: /^\/empresas(\/|$)/, areas: ["parceiros"] },
  { re: /^\/admin\/destaques(\/|$)/, areas: ["parceiros"] },
  { re: /^\/corporativo-cadastro\/admin(\/|$)/, areas: ["parceiros"] },
  { re: /^\/admin\/pedidos(\/|$)/, areas: ["alimentacao"] },
  { re: /^\/(empresas-alimentos|food-delivery|subcategorias-alimentacao)\/admin(\/|$)/, areas: ["alimentacao"] },
  { re: /^\/motorista-app\/admin\/entregadores(\/|$)/, areas: ["entregas"] },
  { re: /^\/motorista-app\/admin\/\d+$/, metodo: "DELETE" },
  { re: /^\/motorista-app\/admin\/agendamentos(\/|$)/, areas: ["motoristas"] },
  { re: /^\/motorista-app\/admin(\/|$)/, areas: ["motoristas", "entregas"] },
  { re: /^\/motorista-app\/corrida\/simular$/, areas: ["motoristas"], consulta: true },
  { re: /^\/motorista-app\/entrega\/simular$/, areas: ["entregas", "delivery"], consulta: true },
  { re: /^\/admin\/(categorias-corrida|modelos-veiculo|motivos-cancelamento)(\/|$)/, areas: ["motoristas"] },
  { re: /^\/admin\/indicacao(\/|$)/, areas: ["afiliados", "motoristas", "entregas", "delivery", "parceiros", "usuarios"] },
  { re: /^\/entregas?\/admin(\/|$)/, areas: ["entregas"] },
  { re: /^\/delivery\/admin(\/|$)/, areas: ["delivery"] },
  { re: /^\/ecommerce\/admin(\/|$)/, areas: ["ecommerce"] },
  { re: /^\/tur-viagens\/admin(\/|$)/, areas: ["tur"] },
  { re: /^\/afiliados\/admin(\/|$)/, areas: ["afiliados"] },
  { re: /^\/sos\/admin(\/|$)/, areas: ["sos"] },
  { re: /^\/admin\/suporte(\/|$)/, areas: ["suporte"] },
  { re: /^\/admin\/tracking(\/|$)/, areas: ["tracking"] },
  { re: /^\/admin\/push(\/|$)/, areas: ["push"] },
];

export function sanitizarPermissoes(input: unknown): Permissoes {
  const out: Permissoes = {};
  if (!input || typeof input !== "object") return out;
  for (const area of AREAS_ADMIN) {
    const v = (input as Record<string, unknown>)[area];
    if (v === "ver" || v === "alterar") out[area] = v;
  }
  return out;
}

/** O funcionário pode usar esta rota da API com as permissões dele? */
export function funcionarioPodeAcessar(req: Request, permissoes: Permissoes): boolean {
  const path = (req.originalUrl || req.url).split("?")[0].replace(/^\/api(?=\/)/, "").replace(/\/+$/, "") || "/";
  const metodo = req.method.toUpperCase();
  const regra = REGRAS.find((r) => r.re.test(path) && (!r.metodo || r.metodo === metodo));
  if (!regra) return false;
  if (regra.livre) return true;
  const leitura = metodo === "GET" || metodo === "HEAD" || !!regra.consulta;
  if ((regra.areas || []).some((a) => permissoes[a] === "alterar" || (leitura && permissoes[a] === "ver"))) return true;
  return leitura && (regra.leitura || []).some((a) => !!permissoes[a]);
}

let schemaPronto: Promise<void> | null = null;
export function ensureFuncionarioSchema(): Promise<void> {
  if (!schemaPronto) {
    schemaPronto = (async () => {
      await db.execute(sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS admin_permissoes JSONB NOT NULL DEFAULT '{}'::jsonb`);
      await db.execute(sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS admin_cargo VARCHAR(60)`);
    })().catch((err) => { schemaPronto = null; throw err; });
  }
  return schemaPronto;
}
