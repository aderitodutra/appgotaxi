import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { normalizarTelefone, telefoneNormalizadoSql } from "./telefone";
import { pctApp } from "./divisaoCarteira";

export function decodeClienteToken(token: string | undefined | null): number | null {
  if (!token) return null;
  try {
    const decoded = Buffer.from(String(token), "base64").toString("utf-8");
    const m = decoded.match(/^cl_(\d+):/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export function decodeClienteTokenFromReq(req: any): number | null {
  const auth = req?.headers?.authorization;
  let token: string | null = null;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) token = auth.slice(7);
  if (!token) token = req?.body?.cliente_token ?? req?.body?.clienteToken ?? req?.body?.token ?? null;
  return decodeClienteToken(token);
}

export async function resolveAfiliadoByCode(
  codigo: string,
): Promise<{ afiliadoId: number; ownerUsuarioId: number } | null> {
  const cod = String(codigo || "").trim().toUpperCase();
  if (!cod) return null;

  const direct = (await db.execute(sql`
    SELECT id, usuario_id FROM afiliados
    WHERE UPPER(codigo) = ${cod} AND status = 'ativo'
    LIMIT 1
  `)).rows as any[];
  if (direct.length) return { afiliadoId: direct[0].id, ownerUsuarioId: direct[0].usuario_id };

  const byUser = (await db.execute(sql`
    SELECT id FROM usuarios WHERE UPPER(codigo_referral) = ${cod} AND ativo = true LIMIT 1
  `)).rows as any[];
  if (byUser.length) {
    const uid = byUser[0].id;
    const ins = (await db.execute(sql`
      INSERT INTO afiliados (usuario_id, codigo, status)
      VALUES (${uid}, ${cod}, 'ativo')
      ON CONFLICT (usuario_id) DO UPDATE SET status = 'ativo'
      RETURNING id, usuario_id
    `)).rows as any[];
    return { afiliadoId: ins[0].id, ownerUsuarioId: ins[0].usuario_id };
  }

  const byMoto = (await db.execute(sql`
    SELECT id, nome, email, telefone, senha_pin, codigo_referral
    FROM motoristas_app WHERE UPPER(codigo_referral) = ${cod} AND ativo = true LIMIT 1
  `)).rows as any[];
  if (byMoto.length) {
    const shadow = [await usuarioSombraMotorista(byMoto[0])];
    const uid = shadow[0].id;
    const ins = (await db.execute(sql`
      INSERT INTO afiliados (usuario_id, codigo, status)
      VALUES (${uid}, ${cod}, 'ativo')
      ON CONFLICT (usuario_id) DO UPDATE SET usuario_id = EXCLUDED.usuario_id
      RETURNING id, usuario_id
    `)).rows as any[];
    return { afiliadoId: ins[0].id, ownerUsuarioId: ins[0].usuario_id };
  }

  return null;
}

// Conta em `usuarios` que representa o motorista no programa de afiliados.
// Usa o afiliado que já tem o código de indicação do motorista; senão busca só pelo
// e-mail, porque o telefone pode estar em contas de outras pessoas ou empresas.
// A conta nova fica sem telefone para não disputar o login de cliente com o mesmo número.
export async function usuarioSombraMotorista(m: any): Promise<any> {
  if (m.codigo_referral) {
    const dono = (await db.execute(sql`
      SELECT u.id, u.nome, u.email, u.senha_hash, u.avatar
      FROM afiliados a JOIN usuarios u ON u.id = a.usuario_id
      WHERE UPPER(a.codigo) = ${String(m.codigo_referral).trim().toUpperCase()}
        AND (
          (${m.email ? String(m.email).trim().toLowerCase() : null}::text IS NOT NULL AND LOWER(u.email) = ${m.email ? String(m.email).trim().toLowerCase() : null})
          OR ${telefoneNormalizadoSql("u.telefone")} = ${normalizarTelefone(m.telefone)}
        )
      LIMIT 1
    `)).rows as any[];
    if (dono.length) return dono[0];
  }
  const emailShadow = (m.email || `mot${m.id}@motorista.gotaxi`).toLowerCase();
  const existing = (await db.execute(sql`
    SELECT id, nome, email, senha_hash, avatar FROM usuarios
    WHERE LOWER(email) = ${emailShadow}
    ORDER BY id LIMIT 1
  `)).rows as any[];
  if (existing.length) return existing[0];
  const ins = (await db.execute(sql`
    INSERT INTO usuarios (nome, email, senha_hash, telefone, empresa_id, papel, ativo)
    VALUES (${m.nome}, ${emailShadow}, ${String(m.senha_pin)}, NULL, 1, 'cliente', true)
    RETURNING id, nome, email, senha_hash, avatar
  `)).rows as any[];
  return ins[0];
}

export interface GerarComissaoOpts {
  usuarioId: number | null | undefined;
  usuarioEmail?: string | null;
  usuarioTelefone?: string | null;
  valor: number | null | undefined;
  tipoEvento: string;
  origemEvento?: string;
  referenciaId?: number | null;
  descricao?: string | null;
  /** Empresa que vendeu: gera comissão para quem indicou a empresa. */
  empresaId?: number | null;
  /** Motorista/entregador que fez o serviço: gera comissão para quem o indicou. */
  motoristaId?: number | null;
}

/** Percentual que a GoTaxi fica da venda: do motorista, da empresa ou o padrão da plataforma. */
async function percentualLucroApp(empresaId?: number | null, motoristaId?: number | null): Promise<number> {
  if (motoristaId) {
    const m = (await db.execute(sql`SELECT percentual_repasse FROM motoristas_app WHERE id = ${motoristaId} LIMIT 1`)).rows as any[];
    return pctApp(m[0]?.percentual_repasse);
  }
  if (empresaId) {
    const e = (await db.execute(sql`SELECT taxa_app FROM empresas WHERE id = ${empresaId} LIMIT 1`)).rows as any[];
    const taxa = e[0]?.taxa_app;
    if (taxa !== null && taxa !== undefined && Number.isFinite(Number(taxa))) return Math.min(100, Math.max(0, Number(taxa)));
  }
  const cfg = (await db.execute(sql`SELECT taxa_repasse FROM configuracoes_plataforma LIMIT 1`).catch(() => ({ rows: [] }))).rows as any[];
  const padrao = Number(cfg[0]?.taxa_repasse);
  return Number.isFinite(padrao) && padrao > 0 ? Math.min(100, padrao) : 3;
}

interface RegistroComissao {
  afiliadoId: number;
  eventKey: string;
  valorTransacao: number;
  lucroApp: number;
  tipoEvento: string;
  referenciaId: number | null;
  descricao: string | null;
  indicado: { usuarioId: number | null; nome: string | null; email: string | null; tipo: string };
}

async function registrarComissao(r: RegistroComissao): Promise<void> {
  const pctRows = (await db.execute(sql`
    SELECT
      COALESCE(
        (SELECT a.percentual_comissao FROM afiliados a WHERE a.id = ${r.afiliadoId}),
        (SELECT c.percentual_comissao FROM afiliados_config c LIMIT 1),
        10
      ) AS pct
  `)).rows as any[];
  const pct = Number(pctRows[0]?.pct ?? 10);
  const valorComissao = Math.round(r.lucroApp * pct) / 100;
  if (valorComissao <= 0) return;

  await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${r.eventKey}, 0))`);

    if (r.referenciaId != null) {
      const existing = (await tx.execute(sql`
        SELECT id FROM afiliado_comissoes WHERE event_key = ${r.eventKey} LIMIT 1
      `)).rows as any[];
      if (existing.length) return;
    }

    const ind = r.indicado;
    let indicado = (ind.usuarioId != null
      ? await tx.execute(sql`
          SELECT id FROM afiliado_indicacoes
          WHERE afiliado_id = ${r.afiliadoId}
            AND (
              usuario_indicado_id = ${ind.usuarioId}
              OR (${ind.email} IS NOT NULL AND LOWER(email_indicado) = LOWER(${ind.email}))
            )
          ORDER BY id DESC LIMIT 1`)
      : await tx.execute(sql`
          SELECT id FROM afiliado_indicacoes
          WHERE afiliado_id = ${r.afiliadoId} AND usuario_indicado_id IS NULL
            AND (
              (${ind.email} IS NOT NULL AND LOWER(email_indicado) = LOWER(${ind.email}))
              OR LOWER(TRIM(nome_indicado)) = LOWER(TRIM(${ind.nome ?? ""}))
            )
          ORDER BY id DESC LIMIT 1`)
    ).rows as any[];

    if (!indicado.length) {
      indicado = (await tx.execute(sql`
        INSERT INTO afiliado_indicacoes
          (afiliado_id, usuario_indicado_id, nome_indicado, email_indicado, tipo_indicado, status)
        VALUES
          (${r.afiliadoId}, ${ind.usuarioId}, ${ind.nome}, ${ind.email}, ${ind.tipo}, 'ativo')
        RETURNING id
      `)).rows as any[];
      await tx.execute(sql`
        UPDATE afiliados SET total_indicados = total_indicados + 1 WHERE id = ${r.afiliadoId}
      `);
    }

    await tx.execute(sql`
      INSERT INTO afiliado_comissoes
        (afiliado_id, indicado_id, tipo_evento, valor_transacao, percentual,
         valor_comissao, status, referencia_id, descricao, event_key)
      VALUES
        (${r.afiliadoId}, ${indicado[0].id}, ${r.tipoEvento}, ${r.valorTransacao}, ${pct},
         ${valorComissao}, 'aprovado', ${r.referenciaId}, ${r.descricao},
         ${r.referenciaId != null ? r.eventKey : null})
    `);

    await tx.execute(sql`
      UPDATE afiliados SET
        saldo = saldo + ${valorComissao},
        total_ganhos = total_ganhos + ${valorComissao},
        total_comissoes = total_comissoes + 1
      WHERE id = ${r.afiliadoId}
    `);
  });
}

/**
 * Gera a comissão de afiliado de uma venda/serviço finalizado. Nunca lança erro.
 *
 * A comissão é o percentual do afiliado (afiliados.percentual_comissao ou o
 * padrão do Super Admin) sobre o LUCRO da GoTaxi na venda, não sobre o valor
 * total. Ex.: venda de R$ 100, GoTaxi fica com 3% = R$ 3,00, afiliado com 10%
 * recebe R$ 0,30.
 *
 * Cliente indicado não gera comissão (cliente não gera renda para a GoTaxi).
 * Recebe comissão quem indicou:
 *  - a empresa que vendeu (empresas.indicado_por), quando `empresaId` é informado;
 *  - o motorista/entregador que fez o serviço (motoristas_app.indicado_por),
 *    quando `motoristaId` é informado.
 */
/** Empresa ou profissional responsável pela venda, a partir do evento já usado nas chamadas. */
async function vendedorDoEvento(tipoEvento: string, origem: string, ref: number): Promise<{ empresaId: number | null; motoristaId: number | null }> {
  const umValor = async (q: any, col: string) => {
    try {
      const rows = (await db.execute(q)).rows as any[];
      return Number(rows[0]?.[col]) || null;
    } catch { return null; }
  };
  let empresaId: number | null = null;
  let motoristaId: number | null = null;
  if (origem === "pedidos_pdv") empresaId = await umValor(sql`SELECT empresa_id FROM pedidos_pdv WHERE id = ${ref}`, "empresa_id");
  else if (origem === "pedidos") empresaId = await umValor(sql`SELECT empresa_id FROM pedidos WHERE id = ${ref}`, "empresa_id");
  else if (tipoEvento === "passagem" || origem === "viagens_passagens") empresaId = await umValor(sql`SELECT empresa_id FROM viagens_passagens WHERE id = ${ref}`, "empresa_id");
  else if (tipoEvento === "reserva_passagem") empresaId = await umValor(sql`SELECT empresa_id FROM reservas WHERE id = ${ref}`, "empresa_id");
  else if (tipoEvento === "servico") empresaId = await umValor(sql`SELECT empresa_id FROM agendamentos WHERE id = ${ref}`, "empresa_id");
  else if (tipoEvento === "encomenda") empresaId = await umValor(sql`SELECT empresa_id FROM encomendas WHERE id = ${ref}`, "empresa_id");
  else if (origem === "carona_reservas") empresaId = await umValor(sql`SELECT c.empresa_id FROM carona_reservas r JOIN caronas c ON c.id = r.carona_id WHERE r.id = ${ref}`, "empresa_id");
  else if (tipoEvento === "corrida") motoristaId = await umValor(sql`SELECT motorista_id FROM corridas_solicitadas WHERE corrida_id = ${ref} AND status = 'finalizada' ORDER BY id DESC LIMIT 1`, "motorista_id");
  else if (tipoEvento === "entrega") motoristaId = await umValor(sql`SELECT profissional_id FROM entregas_solicitadas WHERE entrega_id = ${ref} AND status = 'finalizada' ORDER BY id DESC LIMIT 1`, "profissional_id");
  return { empresaId, motoristaId };
}

/** Mesma venda pode passar por mais de uma rota (app, PDV, entregador): a chave usa a tabela de origem, não o nome do evento. */
function fonteDoEvento(tipoEvento: string, origem: string): string {
  if (tipoEvento === "passagem" || origem === "viagens_passagens") return "viagens_passagens";
  if (tipoEvento === "reserva_passagem") return "reservas";
  if (tipoEvento === "servico") return "agendamentos";
  if (tipoEvento === "encomenda") return "encomendas";
  return origem;
}

export async function gerarComissaoCliente(opts: GerarComissaoOpts): Promise<void> {
  const { valor, tipoEvento, origemEvento, descricao } = opts;
  const referenciaId = opts.referenciaId ?? null;
  const valorNum = Number(valor || 0);
  if (valorNum <= 0 || referenciaId == null) return;
  const origem = origemEvento || tipoEvento;
  const fonte = fonteDoEvento(tipoEvento, origem);

  let lucroApp = 0;
  let empresaId: number | null = opts.empresaId ?? null;
  let motoristaId: number | null = opts.motoristaId ?? null;
  try {
    if (!empresaId && !motoristaId) ({ empresaId, motoristaId } = await vendedorDoEvento(tipoEvento, origem, referenciaId));
    if (!empresaId && !motoristaId) return;
    const pctLucro = await percentualLucroApp(empresaId, motoristaId);
    lucroApp = Math.round(valorNum * pctLucro) / 100;
  } catch (err) {
    console.error("[comissaoAfiliado] lucro erro:", err);
    return;
  }
  if (lucroApp <= 0) return;

  // Empresa indicada
  if (empresaId) {
    try {
      const e = (await db.execute(sql`
        SELECT id, nome, email, indicado_por FROM empresas WHERE id = ${empresaId} LIMIT 1
      `)).rows as any[];
      const codigo = e[0]?.indicado_por;
      const afi = codigo ? await resolveAfiliadoByCode(String(codigo)) : null;
      if (afi) {
        await registrarComissao({
          afiliadoId: afi.afiliadoId,
          eventKey: `${afi.afiliadoId}:empresa-${empresaId}:${fonte}:${referenciaId}`,
          valorTransacao: valorNum, lucroApp, tipoEvento, referenciaId,
          descricao: `${descricao ?? tipoEvento} · empresa indicada ${e[0]?.nome ?? ""}`.trim(),
          indicado: { usuarioId: null, nome: e[0]?.nome ?? null, email: e[0]?.email ?? null, tipo: "empresa" },
        });
      }
    } catch (err) {
      console.error("[comissaoAfiliado] empresa erro:", err);
    }
  }

  // Motorista/entregador indicado
  if (motoristaId) {
    try {
      const m = (await db.execute(sql`
        SELECT id, nome, email, indicado_por, tipo_profissional FROM motoristas_app WHERE id = ${motoristaId} LIMIT 1
      `)).rows as any[];
      const codigo = m[0]?.indicado_por;
      const afi = codigo ? await resolveAfiliadoByCode(String(codigo)) : null;
      if (afi) {
        await registrarComissao({
          afiliadoId: afi.afiliadoId,
          eventKey: `${afi.afiliadoId}:motorista-${motoristaId}:${fonte}:${referenciaId}`,
          valorTransacao: valorNum, lucroApp, tipoEvento, referenciaId,
          descricao: `${descricao ?? tipoEvento} · ${m[0]?.tipo_profissional || "motorista"} indicado ${m[0]?.nome ?? ""}`.trim(),
          indicado: { usuarioId: null, nome: m[0]?.nome ?? null, email: m[0]?.email ?? null, tipo: m[0]?.tipo_profissional || "motorista" },
        });
      }
    } catch (err) {
      console.error("[comissaoAfiliado] motorista erro:", err);
    }
  }
}
