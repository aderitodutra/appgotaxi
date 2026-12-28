import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import multer from "multer";
import { receitaModulos } from "./admin-dashboard";

// Caixa da própria GoTaxi (só Super Admin). Não mexe em pagamentos, repasses ou Mercado Pago.
const router: IRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const TIPOS_ARQUIVO = ["image/jpeg", "image/png", "image/webp", "application/pdf"];

const CATEGORIAS_PADRAO: [string, "entrada" | "saida"][] = [
  ["Receita GoTaxi", "entrada"], ["Aporte de investidor", "entrada"], ["Outras entradas", "entrada"],
  ["Salários", "saida"], ["Vale / Adiantamento", "saida"], ["Bônus", "saida"], ["Aluguel", "saida"],
  ["Servidor / Sistemas", "saida"], ["Marketing", "saida"], ["Impostos", "saida"],
  ["Mercado Pago (tarifas)", "saida"], ["Retirada do admin", "saida"], ["Retirada do investidor", "saida"],
  ["Outras despesas", "saida"],
];

let schemaPronto: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  if (!schemaPronto) {
    schemaPronto = (async () => {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_categorias (
        id SERIAL PRIMARY KEY, nome VARCHAR(60) NOT NULL UNIQUE,
        tipo VARCHAR(10) NOT NULL CHECK (tipo IN ('entrada','saida')), criado_em TIMESTAMPTZ DEFAULT NOW())`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_pessoas (
        id SERIAL PRIMARY KEY, tipo VARCHAR(15) NOT NULL CHECK (tipo IN ('funcionario','socio')),
        nome VARCHAR(120) NOT NULL, cpf VARCHAR(20), cargo VARCHAR(60), salario NUMERIC(12,2) NOT NULL DEFAULT 0,
        chave_pix VARCHAR(120), dia_pagamento INTEGER, admissao DATE, usuario_id INTEGER,
        ativo BOOLEAN NOT NULL DEFAULT TRUE, obs TEXT, criado_em TIMESTAMPTZ DEFAULT NOW())`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_comprovantes (
        id SERIAL PRIMARY KEY, nome VARCHAR(200) NOT NULL, mime VARCHAR(60) NOT NULL,
        dados BYTEA NOT NULL, criado_em TIMESTAMPTZ DEFAULT NOW())`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_lancamentos (
        id SERIAL PRIMARY KEY, tipo VARCHAR(10) NOT NULL CHECK (tipo IN ('entrada','saida')),
        data DATE NOT NULL, valor NUMERIC(12,2) NOT NULL CHECK (valor > 0), categoria VARCHAR(60) NOT NULL,
        descricao TEXT, forma VARCHAR(20), favorecido VARCHAR(160), pessoa_id INTEGER REFERENCES fin_pessoas(id),
        comprovante_id INTEGER REFERENCES fin_comprovantes(id), conta_id INTEGER,
        criado_por VARCHAR(160), criado_em TIMESTAMPTZ DEFAULT NOW())`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_fin_lancamentos_data ON fin_lancamentos (data)`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_contas (
        id SERIAL PRIMARY KEY, favorecido VARCHAR(160) NOT NULL, pessoa_id INTEGER REFERENCES fin_pessoas(id),
        categoria VARCHAR(60) NOT NULL, descricao TEXT, valor NUMERIC(12,2) NOT NULL CHECK (valor > 0),
        vencimento DATE NOT NULL, recorrente BOOLEAN NOT NULL DEFAULT FALSE,
        status VARCHAR(10) NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','paga','cancelada')),
        pago_em DATE, lancamento_id INTEGER, salario_ref VARCHAR(20) UNIQUE, origem_id INTEGER, criado_em TIMESTAMPTZ DEFAULT NOW())`);
      await db.execute(sql`ALTER TABLE fin_contas ADD COLUMN IF NOT EXISTS dia_recorrencia INTEGER`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_receita_dia (
        dia DATE PRIMARY KEY, valor NUMERIC(12,2) NOT NULL, detalhe JSONB, calculado_em TIMESTAMPTZ DEFAULT NOW())`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS fin_log (
        id SERIAL PRIMARY KEY, acao VARCHAR(40) NOT NULL, detalhe JSONB, usuario VARCHAR(160), criado_em TIMESTAMPTZ DEFAULT NOW())`);
      for (const [nome, tipo] of CATEGORIAS_PADRAO) {
        await db.execute(sql`INSERT INTO fin_categorias (nome, tipo) VALUES (${nome}, ${tipo}) ON CONFLICT (nome) DO NOTHING`);
      }
    })().catch((err) => { schemaPronto = null; throw err; });
  }
  return schemaPronto;
}

router.use(async (_req, res, next) => {
  try { await ensureSchema(); next(); } catch (err) { console.error("[financeiro-empresa] schema:", err); res.status(500).json({ error: "server_error" }); }
});

const quem = (req: any) => String(req.adminUser?.email || req.adminUser?.nome || "admin");
const num = (v: unknown) => Number(v) || 0;
// Aceita 2500, 2500.5, 2500,50, 2.500 e 2.500,00.
const centavos = (v: unknown) => {
  let t = String(v ?? "").trim().replace(/\s|R\$/g, "");
  if (t.includes(",") || /^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  return Math.round(num(t) * 100) / 100;
};
const dataOk = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
const texto = (v: unknown, max: number) => (v === undefined || v === null ? null : String(v).trim().slice(0, max) || null);
const FORMAS = ["pix", "transferencia", "dinheiro", "cartao", "boleto", "outro"];

// Data de hoje e mês atual no horário de Brasília.
function hojeBr(): string { return new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10); }
function mesParam(v: unknown): string { return typeof v === "string" && /^\d{4}-\d{2}$/.test(v) ? v : hojeBr().slice(0, 7); }
function limitesMes(mes: string): { inicio: string; fim: string } {
  const [y, m] = mes.split("-").map(Number);
  const fim = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  return { inicio: `${mes}-01`, fim };
}
function maisDias(dia: string, n: number): string {
  return new Date(Date.parse(`${dia}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
}

// Receita GoTaxi de um dia de Brasília (00h–24h = 03h–03h UTC), mesma conta do Dashboard.
async function receitaDoDia(dia: string): Promise<{ valor: number; detalhe: Record<string, number> }> {
  const mods = await receitaModulos(`${dia} 03:00:00`, `${maisDias(dia, 1)} 03:00:00`);
  const detalhe: Record<string, number> = {};
  for (const m of mods) if (m.liquido) detalhe[m.nome] = m.liquido;
  return { valor: Math.round(mods.reduce((t, m) => t + m.liquido, 0) * 100) / 100, detalhe };
}

// Dias antigos ficam gravados; os últimos 7 dias são recalculados, porque uma venda
// criada num dia pode ser concluída ou ter o pagamento aprovado depois.
async function receitaMes(mes: string): Promise<{ dia: string; valor: number; detalhe: Record<string, number> }[]> {
  const { inicio, fim } = limitesMes(mes);
  const hoje = hojeBr();
  const recalcularDesde = maisDias(hoje, -7);
  if (inicio > hoje) return [];
  const salvos = new Map<string, any>();
  for (const r of (await db.execute(sql`SELECT to_char(dia, 'YYYY-MM-DD') AS dia, valor, detalhe FROM fin_receita_dia WHERE dia >= ${inicio}::date AND dia < ${fim}::date`)).rows as any[]) salvos.set(r.dia, r);
  const out: { dia: string; valor: number; detalhe: Record<string, number> }[] = [];
  for (let d = inicio; d < fim && d <= hoje; d = maisDias(d, 1)) {
    if (d < recalcularDesde && salvos.has(d)) { const s = salvos.get(d); out.push({ dia: d, valor: num(s.valor), detalhe: s.detalhe || {} }); continue; }
    const r = await receitaDoDia(d);
    if (d < hoje) {
      await db.execute(sql`INSERT INTO fin_receita_dia (dia, valor, detalhe) VALUES (${d}::date, ${r.valor}, ${JSON.stringify(r.detalhe)}::jsonb)
        ON CONFLICT (dia) DO UPDATE SET valor = EXCLUDED.valor, detalhe = EXCLUDED.detalhe, calculado_em = NOW()`);
    }
    out.push({ dia: d, ...r });
  }
  return out.filter(r => r.valor > 0);
}

// Salário do mês vira conta a pagar (uma por funcionário e mês).
async function gerarSalarios(mes: string): Promise<void> {
  const [y, m] = mes.split("-").map(Number);
  const ultimoDia = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const pessoas = (await db.execute(sql`SELECT id, nome, salario, dia_pagamento, admissao FROM fin_pessoas
    WHERE tipo = 'funcionario' AND ativo AND salario > 0 AND (admissao IS NULL OR admissao < ${limitesMes(mes).fim}::date)`)).rows as any[];
  for (const p of pessoas) {
    const dia = Math.min(Math.max(num(p.dia_pagamento) || 5, 1), ultimoDia);
    await db.execute(sql`INSERT INTO fin_contas (favorecido, pessoa_id, categoria, descricao, valor, vencimento, salario_ref)
      VALUES (${p.nome}, ${p.id}, 'Salários', ${`Salário ${mes.slice(5)}/${mes.slice(0, 4)}`}, ${num(p.salario)},
              ${`${mes}-${String(dia).padStart(2, "0")}`}::date, ${`${p.id}:${mes}`})
      ON CONFLICT (salario_ref) DO NOTHING`);
  }
}

async function salvarComprovante(file?: Express.Multer.File): Promise<number | null> {
  if (!file) return null;
  if (!TIPOS_ARQUIVO.includes(file.mimetype)) throw Object.assign(new Error("tipo"), { status: 400, msg: "Comprovante deve ser JPG, PNG, WEBP ou PDF." });
  const nome = String(file.originalname || "comprovante").slice(0, 200);
  const [r] = (await db.execute(sql`INSERT INTO fin_comprovantes (nome, mime, dados) VALUES (${nome}, ${file.mimetype}, ${file.buffer}) RETURNING id`)).rows as any[];
  return Number(r.id);
}

function erro(res: any, err: any, onde: string) {
  if (err?.status) return res.status(err.status).json({ error: err.msg });
  console.error(`[financeiro-empresa] ${onde}:`, err);
  return res.status(500).json({ error: "Erro no servidor." });
}

const comUpload = (campo: string) => (req: any, res: any, next: any) =>
  upload.single(campo)(req, res, (err: any) => (err ? res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Comprovante maior que 5 MB." : "Arquivo inválido." }) : next()));

// ── Categorias ───────────────────────────────────────────────────────────────
router.get("/categorias", async (_req, res) => {
  const r = await db.execute(sql`SELECT id, nome, tipo FROM fin_categorias ORDER BY tipo, nome`);
  return res.json(r.rows);
});
router.post("/categorias", async (req, res) => {
  const nome = texto(req.body?.nome, 60);
  const tipo = req.body?.tipo === "entrada" ? "entrada" : "saida";
  if (!nome) return res.status(400).json({ error: "Informe o nome da categoria." });
  await db.execute(sql`INSERT INTO fin_categorias (nome, tipo) VALUES (${nome}, ${tipo}) ON CONFLICT (nome) DO NOTHING`);
  return res.status(201).json({ ok: true });
});

// ── Resumo do mês ────────────────────────────────────────────────────────────
router.get("/resumo", async (req, res) => {
  try {
    const mes = mesParam(req.query.mes);
    const { inicio, fim } = limitesMes(mes);
    await gerarSalarios(mes);
    const receita = await receitaMes(mes);
    const receitaTotal = receita.reduce((t, r) => t + r.valor, 0);
    const cats = (await db.execute(sql`SELECT tipo, categoria, SUM(valor) AS total FROM fin_lancamentos
      WHERE data >= ${inicio}::date AND data < ${fim}::date GROUP BY tipo, categoria ORDER BY total DESC`)).rows as any[];
    const entradas = cats.filter(c => c.tipo === "entrada").reduce((t, c) => t + num(c.total), 0) + receitaTotal;
    const saidas = cats.filter(c => c.tipo === "saida").reduce((t, c) => t + num(c.total), 0);
    const hoje = hojeBr();
    const vencendo = (await db.execute(sql`SELECT id, favorecido, categoria, descricao, valor, to_char(vencimento, 'YYYY-MM-DD') AS vencimento
      FROM fin_contas WHERE status = 'aberta' AND vencimento <= ${maisDias(hoje, 7)}::date ORDER BY vencimento LIMIT 20`)).rows;
    const [aPagar] = (await db.execute(sql`SELECT COALESCE(SUM(valor), 0) AS total, COUNT(*) AS qtd FROM fin_contas
      WHERE status = 'aberta' AND vencimento >= ${inicio}::date AND vencimento < ${fim}::date`)).rows as any[];
    const porCategoria = cats.map(c => ({ tipo: c.tipo, categoria: c.categoria, total: num(c.total) }));
    if (receitaTotal > 0) porCategoria.unshift({ tipo: "entrada", categoria: "Receita GoTaxi", total: Math.round(receitaTotal * 100) / 100 });
    return res.json({
      mes, hoje,
      entradas: Math.round(entradas * 100) / 100, saidas: Math.round(saidas * 100) / 100,
      saldo: Math.round((entradas - saidas) * 100) / 100, receitaGotaxi: Math.round(receitaTotal * 100) / 100,
      aPagarMes: num(aPagar?.total), contasAbertasMes: num(aPagar?.qtd), vencendo, porCategoria,
    });
  } catch (err) { return erro(res, err, "resumo"); }
});

// ── Lançamentos (entradas e saídas) ──────────────────────────────────────────
async function listarLancamentos(mes: string) {
  const { inicio, fim } = limitesMes(mes);
  const manuais = (await db.execute(sql`SELECT l.id, l.tipo, to_char(l.data, 'YYYY-MM-DD') AS data, l.valor, l.categoria, l.descricao,
      l.forma, l.favorecido, l.pessoa_id, p.nome AS pessoa_nome, p.tipo AS pessoa_tipo, l.comprovante_id, l.conta_id, l.criado_por
    FROM fin_lancamentos l LEFT JOIN fin_pessoas p ON p.id = l.pessoa_id
    WHERE l.data >= ${inicio}::date AND l.data < ${fim}::date ORDER BY l.data DESC, l.id DESC`)).rows as any[];
  const receita = (await receitaMes(mes)).map(r => ({
    id: `r-${r.dia}`, tipo: "entrada", data: r.dia, valor: r.valor, categoria: "Receita GoTaxi",
    descricao: Object.entries(r.detalhe).map(([k, v]) => `${k}: R$ ${v.toFixed(2).replace(".", ",")}`).join(" · "),
    forma: null, favorecido: null, pessoa_id: null, pessoa_nome: null, comprovante_id: null, automatico: true,
  }));
  return [...manuais.map(l => ({ ...l, valor: num(l.valor) })), ...receita]
    .sort((a, b) => (a.data === b.data ? 0 : a.data < b.data ? 1 : -1));
}

router.get("/lancamentos", async (req, res) => {
  try { return res.json(await listarLancamentos(mesParam(req.query.mes))); } catch (err) { return erro(res, err, "lancamentos"); }
});

router.post("/lancamentos", comUpload("comprovante"), async (req: any, res) => {
  try {
    const b = req.body || {};
    const tipo = b.tipo === "entrada" ? "entrada" : b.tipo === "saida" ? "saida" : null;
    const valor = centavos(b.valor);
    const categoria = texto(b.categoria, 60);
    if (!tipo) return res.status(400).json({ error: "Escolha entrada ou saída." });
    if (!(valor > 0)) return res.status(400).json({ error: "Informe um valor maior que zero." });
    if (!dataOk(b.data)) return res.status(400).json({ error: "Data inválida." });
    if (!categoria) return res.status(400).json({ error: "Escolha a categoria." });
    if (categoria === "Receita GoTaxi") return res.status(400).json({ error: "A Receita GoTaxi entra sozinha. Use outra categoria." });
    const forma = FORMAS.includes(String(b.forma)) ? String(b.forma) : null;
    const pessoaId = Number(b.pessoa_id) || null;
    const comprovanteId = await salvarComprovante(req.file);
    const [r] = (await db.execute(sql`INSERT INTO fin_lancamentos (tipo, data, valor, categoria, descricao, forma, favorecido, pessoa_id, comprovante_id, criado_por)
      VALUES (${tipo}, ${b.data}::date, ${valor}, ${categoria}, ${texto(b.descricao, 500)}, ${forma}, ${texto(b.favorecido, 160)},
              ${pessoaId}, ${comprovanteId}, ${quem(req)}) RETURNING id`)).rows as any[];
    return res.status(201).json({ id: r.id });
  } catch (err) { return erro(res, err, "novo lancamento"); }
});

router.delete("/lancamentos/:id", async (req: any, res) => {
  try {
    const id = Number(req.params.id);
    const [l] = (await db.execute(sql`DELETE FROM fin_lancamentos WHERE id = ${id} RETURNING *`)).rows as any[];
    if (!l) return res.status(404).json({ error: "Lançamento não encontrado." });
    if (l.conta_id) {
      await db.execute(sql`UPDATE fin_contas SET status = 'aberta', pago_em = NULL, lancamento_id = NULL WHERE id = ${l.conta_id}`);
      // A conta volta a ficar em aberto; a do mês seguinte, criada ao pagar, sai para não duplicar.
      await db.execute(sql`DELETE FROM fin_contas WHERE origem_id = ${l.conta_id} AND status = 'aberta'`);
    }
    await db.execute(sql`INSERT INTO fin_log (acao, detalhe, usuario) VALUES ('excluir_lancamento', ${JSON.stringify(l)}::jsonb, ${quem(req)})`);
    return res.json({ ok: true });
  } catch (err) { return erro(res, err, "excluir lancamento"); }
});

// ── Contas a pagar ───────────────────────────────────────────────────────────
router.get("/contas", async (req, res) => {
  try {
    const mes = mesParam(req.query.mes);
    const { inicio, fim } = limitesMes(mes);
    await gerarSalarios(mes);
    const r = await db.execute(sql`SELECT c.id, c.favorecido, c.pessoa_id, c.categoria, c.descricao, c.valor,
        to_char(c.vencimento, 'YYYY-MM-DD') AS vencimento, c.recorrente, c.status, to_char(c.pago_em, 'YYYY-MM-DD') AS pago_em,
        c.lancamento_id, l.comprovante_id, c.salario_ref IS NOT NULL AS salario
      FROM fin_contas c LEFT JOIN fin_lancamentos l ON l.id = c.lancamento_id
      WHERE (c.vencimento >= ${inicio}::date AND c.vencimento < ${fim}::date)
         OR (c.status = 'aberta' AND c.vencimento < ${inicio}::date)
      ORDER BY (c.status = 'aberta') DESC, c.vencimento, c.id`);
    return res.json(r.rows.map((c: any) => ({ ...c, valor: num(c.valor) })));
  } catch (err) { return erro(res, err, "contas"); }
});

router.post("/contas", async (req, res) => {
  try {
    const b = req.body || {};
    const favorecido = texto(b.favorecido, 160);
    const valor = centavos(b.valor);
    const categoria = texto(b.categoria, 60);
    if (!favorecido) return res.status(400).json({ error: "Informe para quem é a conta." });
    if (!(valor > 0)) return res.status(400).json({ error: "Informe um valor maior que zero." });
    if (!dataOk(b.vencimento)) return res.status(400).json({ error: "Vencimento inválido." });
    if (!categoria) return res.status(400).json({ error: "Escolha a categoria." });
    const [r] = (await db.execute(sql`INSERT INTO fin_contas (favorecido, pessoa_id, categoria, descricao, valor, vencimento, recorrente, dia_recorrencia)
      VALUES (${favorecido}, ${Number(b.pessoa_id) || null}, ${categoria}, ${texto(b.descricao, 500)}, ${valor}, ${b.vencimento}::date, ${!!b.recorrente},
              ${b.recorrente ? Number(String(b.vencimento).slice(8, 10)) : null})
      RETURNING id`)).rows as any[];
    return res.status(201).json({ id: r.id });
  } catch (err) { return erro(res, err, "nova conta"); }
});

// Pagar: vira saída com comprovante; conta mensal ganha a próxima.
router.post("/contas/:id/pagar", comUpload("comprovante"), async (req: any, res) => {
  try {
    const id = Number(req.params.id);
    const data = dataOk(req.body?.data) ? req.body.data : hojeBr();
    const forma = FORMAS.includes(String(req.body?.forma)) ? String(req.body.forma) : null;
    const comprovanteId = await salvarComprovante(req.file);
    const resultado = await db.transaction(async (tx) => {
      const [c] = (await tx.execute(sql`SELECT *, to_char(vencimento, 'YYYY-MM-DD') AS venc FROM fin_contas WHERE id = ${id} FOR UPDATE`)).rows as any[];
      if (!c) return { status: 404, error: "Conta não encontrada." };
      if (c.status !== "aberta") return { status: 400, error: "Esta conta já foi paga ou cancelada." };
      const [l] = (await tx.execute(sql`INSERT INTO fin_lancamentos (tipo, data, valor, categoria, descricao, forma, favorecido, pessoa_id, comprovante_id, conta_id, criado_por)
        VALUES ('saida', ${data}::date, ${c.valor}, ${c.categoria}, ${c.descricao}, ${forma}, ${c.favorecido}, ${c.pessoa_id}, ${comprovanteId}, ${id}, ${quem(req)})
        RETURNING id`)).rows as any[];
      await tx.execute(sql`UPDATE fin_contas SET status = 'paga', pago_em = ${data}::date, lancamento_id = ${l.id} WHERE id = ${id}`);
      // Só uma conta seguinte por conta: pagar de novo após excluir o pagamento não duplica.
      const [jaTem] = (await tx.execute(sql`SELECT 1 FROM fin_contas WHERE origem_id = ${id} LIMIT 1`)).rows as any[];
      if (c.recorrente && !jaTem) {
        const [y, m, diaVenc] = String(c.venc).split("-").map(Number);
        const d = Number(c.dia_recorrencia) || diaVenc;
        const ultimo = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const prox = new Date(Date.UTC(y, m, Math.min(d, ultimo))).toISOString().slice(0, 10);
        await tx.execute(sql`INSERT INTO fin_contas (favorecido, pessoa_id, categoria, descricao, valor, vencimento, recorrente, origem_id, dia_recorrencia)
          VALUES (${c.favorecido}, ${c.pessoa_id}, ${c.categoria}, ${c.descricao}, ${c.valor}, ${prox}::date, true, ${id}, ${d})`);
      }
      return { status: 200 };
    });
    if (resultado.status !== 200) return res.status(resultado.status).json({ error: resultado.error });
    return res.json({ ok: true });
  } catch (err) { return erro(res, err, "pagar conta"); }
});

router.post("/contas/:id/cancelar", async (req: any, res) => {
  try {
    const id = Number(req.params.id);
    const [c] = (await db.execute(sql`UPDATE fin_contas SET status = 'cancelada' WHERE id = ${id} AND status = 'aberta' RETURNING *`)).rows as any[];
    if (!c) return res.status(400).json({ error: "Só contas em aberto podem ser canceladas." });
    await db.execute(sql`INSERT INTO fin_log (acao, detalhe, usuario) VALUES ('cancelar_conta', ${JSON.stringify(c)}::jsonb, ${quem(req)})`);
    return res.json({ ok: true });
  } catch (err) { return erro(res, err, "cancelar conta"); }
});

// ── Funcionários e sócios/investidores ───────────────────────────────────────
router.get("/pessoas", async (_req, res) => {
  const r = await db.execute(sql`SELECT p.id, p.tipo, p.nome, p.cpf, p.cargo, p.salario, p.chave_pix, p.dia_pagamento,
      to_char(p.admissao, 'YYYY-MM-DD') AS admissao, p.usuario_id, u.email AS usuario_email, p.ativo, p.obs,
      COALESCE((SELECT SUM(l.valor) FROM fin_lancamentos l WHERE l.pessoa_id = p.id AND l.tipo = 'saida'
        AND date_trunc('year', l.data) = date_trunc('year', (NOW() - INTERVAL '3 hours')::date)), 0) AS pago_ano
    FROM fin_pessoas p LEFT JOIN usuarios u ON u.id = p.usuario_id ORDER BY p.ativo DESC, p.tipo, p.nome`);
  return res.json(r.rows.map((p: any) => ({ ...p, salario: num(p.salario), pago_ano: num(p.pago_ano) })));
});

// Logins de funcionário do Admin, para ligar ao cadastro.
router.get("/logins-admin", async (_req, res) => {
  const r = await db.execute(sql`SELECT id, nome, email FROM usuarios WHERE papel = 'funcionario' ORDER BY nome`);
  return res.json(r.rows);
});

function dadosPessoa(b: any) {
  const tipo = b.tipo === "socio" ? "socio" : "funcionario";
  const dia = Number(b.dia_pagamento);
  return {
    tipo, nome: texto(b.nome, 120), cpf: texto(b.cpf, 20), cargo: texto(b.cargo, 60),
    salario: tipo === "funcionario" ? Math.max(0, centavos(b.salario)) : 0,
    chave_pix: texto(b.chave_pix, 120), dia_pagamento: dia >= 1 && dia <= 31 ? dia : null,
    admissao: dataOk(b.admissao) ? b.admissao : null, usuario_id: Number(b.usuario_id) || null,
    ativo: b.ativo === undefined ? true : !!b.ativo, obs: texto(b.obs, 500),
  };
}

router.post("/pessoas", async (req, res) => {
  try {
    const d = dadosPessoa(req.body || {});
    if (!d.nome) return res.status(400).json({ error: "Informe o nome." });
    const [r] = (await db.execute(sql`INSERT INTO fin_pessoas (tipo, nome, cpf, cargo, salario, chave_pix, dia_pagamento, admissao, usuario_id, ativo, obs)
      VALUES (${d.tipo}, ${d.nome}, ${d.cpf}, ${d.cargo}, ${d.salario}, ${d.chave_pix}, ${d.dia_pagamento}, ${d.admissao}::date, ${d.usuario_id}, ${d.ativo}, ${d.obs})
      RETURNING id`)).rows as any[];
    return res.status(201).json({ id: r.id });
  } catch (err) { return erro(res, err, "nova pessoa"); }
});

router.patch("/pessoas/:id", async (req, res) => {
  try {
    const d = dadosPessoa(req.body || {});
    if (!d.nome) return res.status(400).json({ error: "Informe o nome." });
    const r = await db.execute(sql`UPDATE fin_pessoas SET tipo = ${d.tipo}, nome = ${d.nome}, cpf = ${d.cpf}, cargo = ${d.cargo},
      salario = ${d.salario}, chave_pix = ${d.chave_pix}, dia_pagamento = ${d.dia_pagamento}, admissao = ${d.admissao}::date,
      usuario_id = ${d.usuario_id}, ativo = ${d.ativo}, obs = ${d.obs} WHERE id = ${Number(req.params.id)} RETURNING id`);
    if (!r.rows.length) return res.status(404).json({ error: "Cadastro não encontrado." });
    // Salários ainda em aberto passam a usar o salário e o dia de pagamento novos.
    if (d.tipo === "funcionario" && d.salario > 0) {
      const dia = d.dia_pagamento || 5;
      await db.execute(sql`UPDATE fin_contas SET favorecido = ${d.nome}, valor = ${d.salario},
        vencimento = make_date(EXTRACT(YEAR FROM vencimento)::int, EXTRACT(MONTH FROM vencimento)::int,
          LEAST(${dia}::int, EXTRACT(DAY FROM (date_trunc('month', vencimento) + INTERVAL '1 month - 1 day'))::int))
        WHERE pessoa_id = ${Number(req.params.id)} AND salario_ref IS NOT NULL AND status = 'aberta'`);
    }
    return res.json({ ok: true });
  } catch (err) { return erro(res, err, "editar pessoa"); }
});

// ── Comprovantes (só com login do Super Admin) ───────────────────────────────
router.get("/comprovantes/:id", async (req, res) => {
  const [c] = (await db.execute(sql`SELECT nome, mime, dados FROM fin_comprovantes WHERE id = ${Number(req.params.id)}`)).rows as any[];
  if (!c) return res.status(404).json({ error: "Comprovante não encontrado." });
  res.setHeader("Content-Type", c.mime);
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(c.nome)}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  return res.send(Buffer.isBuffer(c.dados) ? c.dados : Buffer.from(c.dados));
});

// ── Exportar para Excel (CSV) ────────────────────────────────────────────────
router.get("/exportar", async (req, res) => {
  try {
    const mes = mesParam(req.query.mes);
    const linhas = await listarLancamentos(mes);
    const campo = (v: unknown) => {
      let s = String(v ?? "");
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const csv = ["Data;Tipo;Categoria;Valor;Forma;Para quem / De quem;Descrição"]
      .concat(linhas.map((l: any) => [l.data, l.tipo === "entrada" ? "Entrada" : "Saída", l.categoria,
        num(l.valor).toFixed(2).replace(".", ","), l.forma || "", l.pessoa_nome || l.favorecido || "", l.descricao || ""].map(campo).join(";")))
      .join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="financeiro-${mes}.csv"`);
    return res.send("\uFEFF" + csv);
  } catch (err) { return erro(res, err, "exportar"); }
});

export default router;
