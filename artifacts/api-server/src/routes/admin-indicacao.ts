import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { resolveAfiliadoByCode } from "../lib/comissaoAfiliado";
import { normalizarTelefone } from "../lib/telefone";

// Super Admin: vincular a um afiliado (líder da região) quem gera renda e está sem indicação.
const router: IRouter = Router();

async function afiliadoAtivo(busca: unknown): Promise<any | null> {
  const q = String(busca ?? "").trim();
  if (!q) return null;
  let afiliadoId: number | null = null;
  if (/^\d+$/.test(q)) {
    afiliadoId = Number(q);
  } else {
    const afi = await resolveAfiliadoByCode(q);
    afiliadoId = afi?.afiliadoId ?? null;
  }
  if (!afiliadoId) return null;
  const r = (await db.execute(sql`
    SELECT a.id, a.codigo, u.nome, u.telefone, u.email, u.empresa_id, u.papel
    FROM afiliados a LEFT JOIN usuarios u ON u.id = a.usuario_id
    WHERE a.id = ${afiliadoId} AND a.status = 'ativo' LIMIT 1
  `)).rows as any[];
  return r[0] ?? null;
}

const mesmoTelefone = (a: unknown, b: unknown) =>
  !!a && !!b && normalizarTelefone(a) === normalizarTelefone(b);
const mesmoEmail = (a: unknown, b: unknown) =>
  !!String(a ?? "").trim() && String(a).trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function registrarIndicacao(tx: Tx, afiliadoId: number, nome: string, email: string | null, tipo: string) {
  await tx.execute(sql`
    INSERT INTO afiliado_indicacoes (afiliado_id, nome_indicado, email_indicado, tipo_indicado, tipo_dispositivo, status, bonus_valor)
    VALUES (${afiliadoId}, ${nome}, ${email}, ${tipo}, 'admin', 'pendente', 0)
  `);
  await tx.execute(sql`UPDATE afiliados SET total_indicados = total_indicados + 1 WHERE id = ${afiliadoId}`);
}

const JA_INDICADO = "Já tem indicação e não pode ser migrado.";
const NAO_ENCONTRADO = "Afiliado não encontrado ou inativo.";

router.get("/afiliado", async (req, res) => {
  try {
    const afi = await afiliadoAtivo(req.query.busca);
    if (!afi) return res.status(404).json({ error: NAO_ENCONTRADO });
    return res.json({ id: afi.id, codigo: afi.codigo, nome: afi.nome });
  } catch (e) {
    console.error("admin indicacao busca error:", e);
    return res.status(500).json({ error: "server_error" });
  }
});

// Motoristas, entregadores e Boy Delivery (motoristas_app)
router.patch("/profissional/:id", async (req, res) => {
  const id = parseInt(String(req.params.id));
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "ID inválido" });
  try {
    const m = (await db.execute(sql`
      SELECT id, nome, email, telefone, tipo_profissional, indicado_por, codigo_referral
      FROM motoristas_app WHERE id = ${id} LIMIT 1
    `)).rows as any[];
    if (!m.length) return res.status(404).json({ error: "Cadastro não encontrado." });
    if (String(m[0].indicado_por ?? "").trim()) return res.status(409).json({ error: JA_INDICADO });
    const afi = await afiliadoAtivo(req.body?.afiliado);
    if (!afi) return res.status(404).json({ error: NAO_ENCONTRADO });
    const codigo = String(afi.codigo).trim().toUpperCase();
    if (String(m[0].codigo_referral ?? "").trim().toUpperCase() === codigo || mesmoTelefone(afi.telefone, m[0].telefone) || mesmoEmail(afi.email, m[0].email)) {
      return res.status(400).json({ error: "Não pode ser indicado por ele mesmo." });
    }
    const migrado = await db.transaction(async tx => {
      const up = await tx.execute(sql`
        UPDATE motoristas_app SET indicado_por = ${codigo}
        WHERE id = ${id} AND COALESCE(TRIM(indicado_por), '') = ''
        RETURNING id
      `);
      if (!up.rows.length) return false;
      await registrarIndicacao(tx, afi.id, m[0].nome, m[0].email || null, m[0].tipo_profissional || "motorista");
      return true;
    });
    if (!migrado) return res.status(409).json({ error: JA_INDICADO });
    console.log(`[admin-indicacao] profissional=${id} afiliado=${afi.id} codigo=${codigo}`);
    return res.json({ ok: true, indicado_por: codigo, afiliado_nome: afi.nome });
  } catch (e) {
    console.error("admin indicacao profissional error:", e);
    return res.status(500).json({ error: "server_error" });
  }
});

// Parceiros (empresas)
router.patch("/empresa/:id", async (req, res) => {
  const id = parseInt(String(req.params.id));
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: "ID inválido" });
  try {
    const e = (await db.execute(sql`
      SELECT id, nome, email, telefone, indicado_por FROM empresas WHERE id = ${id} LIMIT 1
    `)).rows as any[];
    if (!e.length) return res.status(404).json({ error: "Empresa não encontrada." });
    if (String(e[0].indicado_por ?? "").trim()) return res.status(409).json({ error: JA_INDICADO });
    const afi = await afiliadoAtivo(req.body?.afiliado);
    if (!afi) return res.status(404).json({ error: NAO_ENCONTRADO });
    const codigo = String(afi.codigo).trim().toUpperCase();
    if ((Number(afi.empresa_id) === id && afi.papel !== "cliente") || mesmoTelefone(afi.telefone, e[0].telefone) || mesmoEmail(afi.email, e[0].email)) {
      return res.status(400).json({ error: "A empresa não pode ser indicada por ela mesma." });
    }
    const migrado = await db.transaction(async tx => {
      const up = await tx.execute(sql`
        UPDATE empresas SET indicado_por = ${codigo}
        WHERE id = ${id} AND COALESCE(TRIM(indicado_por), '') = ''
        RETURNING id
      `);
      if (!up.rows.length) return false;
      await registrarIndicacao(tx, afi.id, e[0].nome, e[0].email || null, "empresa");
      return true;
    });
    if (!migrado) return res.status(409).json({ error: JA_INDICADO });
    console.log(`[admin-indicacao] empresa=${id} afiliado=${afi.id} codigo=${codigo}`);
    return res.json({ ok: true, indicado_por: codigo, afiliado_nome: afi.nome });
  } catch (err) {
    console.error("admin indicacao empresa error:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

export default router;
