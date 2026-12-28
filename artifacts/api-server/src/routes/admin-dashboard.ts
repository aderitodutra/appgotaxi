import { Router } from "express";
import { db } from "@workspace/db";
import { sql, type SQL } from "drizzle-orm";

const router = Router();

type Periodo = "hoje" | "mes" | "total";

// Início do período no horário de Brasília (UTC-3), em UTC, como as datas do banco.
function inicioPeriodo(periodo: Periodo): string | null {
  if (periodo === "total") return null;
  const agoraBr = new Date(Date.now() - 3 * 3600_000);
  const y = agoraBr.getUTCFullYear(), m = agoraBr.getUTCMonth();
  const d = periodo === "hoje" ? agoraBr.getUTCDate() : 1;
  return new Date(Date.UTC(y, m, d, 3)).toISOString().slice(0, 19).replace("T", " ");
}

async function linha(query: SQL): Promise<any> {
  try {
    return (await db.execute(query)).rows[0] ?? {};
  } catch (err) {
    console.error("[admin/dashboard]", err);
    return {};
  }
}

const num = (v: unknown) => Number(v) || 0;
const dinheiro = (v: unknown) => Math.round(num(v) * 100) / 100;

// Ganho da GoTaxi por módulo entre `desde` e `ate` (UTC, sem fuso; null = sem limite).
export async function receitaModulos(desde: string | null, ate: string | null = null) {
  const apos = (col: string) => sql`${desde ? sql`${sql.raw(col)} >= ${desde}::timestamp` : sql`TRUE`} AND ${ate ? sql`${sql.raw(col)} < ${ate}::timestamp` : sql`TRUE`}`;

  const cfg = await linha(sql`SELECT taxa_repasse FROM configuracoes_plataforma LIMIT 1`);
  const padrao = num(cfg.taxa_repasse) > 0 ? Math.min(100, num(cfg.taxa_repasse)) : 3;
  // Mesmo percentual usado na comissão de afiliados: taxa do app da empresa ou o padrão da plataforma.
  const taxaEmpresa = sql`(CASE WHEN e.taxa_app IS NOT NULL THEN LEAST(100, GREATEST(0, e.taxa_app)) ELSE ${padrao} END) / 100.0`;
  const taxaProfissional = sql`(CASE WHEN m.percentual_repasse > 0 THEN LEAST(100, m.percentual_repasse) ELSE 3 END) / 100.0`;

  const profissionais = (tipos: string[]) => linha(sql`
    SELECT COUNT(*) FILTER (WHERE status = 'aprovado' AND ativo IS TRUE) AS ativos,
           COUNT(*) FILTER (WHERE NOT (status = 'aprovado' AND ativo IS TRUE)) AS inativos
    FROM motoristas_app WHERE tipo_profissional IN (${sql.join(tipos.map(t => sql`${t}`), sql`, `)})`);

  const empresas = (modulos: string[]) => linha(sql`
    SELECT COUNT(*) FILTER (WHERE ativo IS TRUE) AS ativos,
           COUNT(*) FILTER (WHERE ativo IS NOT TRUE) AS inativos
    FROM empresas
    WHERE ${sql.join(modulos.map(mod => sql`modulos_ativos::text LIKE ${`%"${mod}"%`}`), sql` OR `)}`);

  // Pagamento pelo app ainda pendente ou recusado não é receita (coluna criada sob demanda pelos pagamentos).
  const pagamentoOk = (alias: string) =>
    sql`COALESCE(to_jsonb(${sql.raw(alias)}) ->> 'pagamento_status', '') NOT IN ('pendente', 'rejeitado')`;

  const vendasPdv = (modulo: string) => linha(sql`
    SELECT COUNT(*) AS vendas, COALESCE(SUM(p.total), 0) AS bruto, COALESCE(SUM(p.total * ${taxaEmpresa}), 0) AS liquido
    FROM pedidos_pdv p LEFT JOIN empresas e ON e.id = p.empresa_id
    WHERE p.modulo = ${modulo} AND p.status = 'entregue' AND ${pagamentoOk("p")} AND ${apos("COALESCE(p.entregue_em, p.criado_em)")}`);

  const [
    motoristas, entregadores, empFood, empEcom, empTur, empServ,
    corridas, entregas, food, ecomPdv, ecomApp, passagens, reservas, servicos,
  ] = await Promise.all([
    profissionais(["motorista"]),
    profissionais(["entregador", "delivery"]),
    empresas(["food"]),
    empresas(["ecommerce"]),
    empresas(["passagens", "tur"]),
    empresas(["servicos"]),
    linha(sql`
      SELECT COUNT(*) AS vendas, COALESCE(SUM(c.valor), 0) AS bruto, COALESCE(SUM(c.valor * ${taxaProfissional}), 0) AS liquido
      FROM corridas c LEFT JOIN motoristas_app m ON m.id = c.motorista_app_id
      WHERE c.status IN ('concluida', 'finalizada') AND ${apos("COALESCE(c.concluido_em, c.criado_em)")}`),
    linha(sql`
      SELECT COUNT(*) AS vendas, COALESCE(SUM(en.valor), 0) AS bruto, COALESCE(SUM(en.valor * ${taxaProfissional}), 0) AS liquido
      FROM entregas en
      LEFT JOIN LATERAL (
        SELECT profissional_id FROM entregas_solicitadas es
        WHERE es.entrega_id = en.id AND es.status = 'finalizada' ORDER BY es.id DESC LIMIT 1
      ) es ON TRUE
      LEFT JOIN motoristas_app m ON m.id = es.profissional_id
      WHERE en.status = 'entregue' AND ${apos("en.criado_em")}`),
    vendasPdv("food"),
    vendasPdv("ecommerce"),
    linha(sql`
      SELECT COUNT(*) AS vendas, COALESCE(SUM(p.total), 0) AS bruto, COALESCE(SUM(p.total * ${taxaEmpresa}), 0) AS liquido
      FROM pedidos p LEFT JOIN empresas e ON e.id = p.empresa_id
      WHERE p.status = 'entregue' AND ${apos("p.criado_em")}`),
    linha(sql`
      SELECT COUNT(*) AS vendas, COALESCE(SUM(v.valor), 0) AS bruto, COALESCE(SUM(v.valor * ${taxaEmpresa}), 0) AS liquido
      FROM viagens_passagens v LEFT JOIN empresas e ON e.id = v.empresa_id
      WHERE v.status = 'confirmado' AND ${pagamentoOk("v")} AND ${apos("v.vendido_em")}`),
    linha(sql`
      SELECT COUNT(*) AS vendas, COALESCE(SUM(r.total), 0) AS bruto, COALESCE(SUM(r.total * ${taxaEmpresa}), 0) AS liquido
      FROM reservas r LEFT JOIN empresas e ON e.id = r.empresa_id
      WHERE r.status IN ('confirmada', 'concluida') AND ${apos("r.criado_em")}`),
    linha(sql`
      SELECT COUNT(*) AS vendas, COALESCE(SUM(COALESCE(a.valor_pago, a.valor)), 0) AS bruto,
             COALESCE(SUM(COALESCE(a.comissao_gotaxi, COALESCE(a.valor_pago, a.valor) * ${taxaEmpresa})), 0) AS liquido
      FROM agendamentos a LEFT JOIN empresas e ON e.id = a.empresa_id
      WHERE a.status = 'concluido'
        AND (a.valor_pago > 0 OR to_jsonb(a) ->> 'pagamento_status' = 'pago')
        AND ${apos("COALESCE(a.pago_em, a.criado_em)")}`),
  ]);

  const soma = (...rs: any[]) => ({
    vendas: rs.reduce((t, r) => t + num(r.vendas), 0),
    bruto: rs.reduce((t, r) => t + num(r.bruto), 0),
    liquido: rs.reduce((t, r) => t + num(r.liquido), 0),
  });

  const modulo = (chave: string, nome: string, rotulo: string, cad: any, v: any) => ({
    chave, nome, rotulo,
    ativos: num(cad.ativos), inativos: num(cad.inativos),
    vendas: num(v.vendas), bruto: dinheiro(v.bruto), liquido: dinheiro(v.liquido),
  });

  return [
      modulo("motoristas", "Motoristas de app", "motoristas", motoristas, soma(corridas)),
      modulo("entregas", "Entregas", "entregadores", entregadores, soma(entregas)),
      modulo("alimentacao", "Alimentação", "empresas", empFood, soma(food)),
      modulo("ecommerce", "E-commerce", "empresas", empEcom, soma(ecomPdv, ecomApp)),
      modulo("tur", "Tur Viagens", "empresas", empTur, soma(passagens, reservas)),
      modulo("servicos", "Serviços", "empresas", empServ, soma(servicos)),
  ];
}

// GET /api/admin/dashboard/modulos?periodo=hoje|mes|total
router.get("/modulos", async (req, res) => {
  const p = String(req.query.periodo || "mes");
  const periodo: Periodo = p === "hoje" || p === "total" ? p : "mes";
  return res.json({ periodo, modulos: await receitaModulos(inicioPeriodo(periodo)) });
});

export default router;
