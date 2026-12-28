import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { ensureFuncionarioSchema, sanitizarPermissoes } from "../lib/adminPermissoes";

// Montado com requireSuperAdmin: só o Super Admin cria e altera funcionários.
const router: IRouter = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cargoValido(v: unknown): string | null {
  const c = String(v ?? "").trim().slice(0, 60);
  return c || null;
}

async function hashSenha(senha: string): Promise<string> {
  const bcrypt = await import("bcryptjs");
  return bcrypt.hash(senha, 10);
}

function linha(r: any) {
  return {
    id: r.id, nome: r.nome, email: r.email, ativo: r.ativo !== false,
    cargo: r.admin_cargo || null, permissoes: sanitizarPermissoes(r.admin_permissoes), criado_em: r.criado_em,
  };
}

router.get("/", async (_req, res) => {
  try {
    await ensureFuncionarioSchema();
    const rows = (await db.execute(sql`
      SELECT id, nome, email, ativo, admin_cargo, admin_permissoes, criado_em
      FROM usuarios WHERE papel = 'funcionario' ORDER BY nome
    `)).rows as any[];
    return res.json(rows.map(linha));
  } catch (err) {
    console.error("funcionarios GET:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

router.post("/", async (req, res) => {
  try {
    await ensureFuncionarioSchema();
    const nome = String(req.body?.nome || "").trim();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const senha = String(req.body?.senha || "");
    if (!nome) return res.status(400).json({ error: "nome_vazio", message: "Informe o nome." });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "email_invalido", message: "E-mail inválido." });
    if (senha.length < 8) return res.status(400).json({ error: "senha_curta", message: "A senha precisa ter pelo menos 8 caracteres." });
    const dup = (await db.execute(sql`SELECT id FROM usuarios WHERE LOWER(TRIM(email)) = ${email} LIMIT 1`)).rows;
    if (dup.length) return res.status(409).json({ error: "email_em_uso", message: "Este e-mail já tem uma conta no GoTaxi." });
    const adminId = Number((req as any).adminUser?.id);
    const [admin] = (await db.execute(sql`SELECT empresa_id FROM usuarios WHERE id = ${adminId}`)).rows as any[];
    const permissoes = JSON.stringify(sanitizarPermissoes(req.body?.permissoes));
    const [novo] = (await db.execute(sql`
      INSERT INTO usuarios (nome, email, senha_hash, papel, empresa_id, ativo, admin_cargo, admin_permissoes)
      VALUES (${nome}, ${email}, ${await hashSenha(senha)}, 'funcionario', ${admin?.empresa_id}, true,
              ${cargoValido(req.body?.cargo)}, ${permissoes}::jsonb)
      RETURNING id, nome, email, ativo, admin_cargo, admin_permissoes, criado_em
    `)).rows as any[];
    return res.status(201).json(linha(novo));
  } catch (err: any) {
    const msg = String(err?.cause?.message || err?.message || "");
    if (err?.code === "23505" || /duplicate key|unique constraint/i.test(msg)) {
      return res.status(409).json({ error: "email_em_uso", message: "Este e-mail já tem uma conta no GoTaxi." });
    }
    console.error("funcionarios POST:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

router.patch("/:id", async (req, res) => {
  try {
    await ensureFuncionarioSchema();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    const [atual] = (await db.execute(sql`SELECT id FROM usuarios WHERE id = ${id} AND papel = 'funcionario'`)).rows as any[];
    if (!atual) return res.status(404).json({ error: "not_found", message: "Funcionário não encontrado." });
    const b = req.body || {};
    if (b.nome !== undefined) {
      const nome = String(b.nome).trim();
      if (!nome) return res.status(400).json({ error: "nome_vazio", message: "Informe o nome." });
      await db.execute(sql`UPDATE usuarios SET nome = ${nome} WHERE id = ${id}`);
    }
    if (b.cargo !== undefined) await db.execute(sql`UPDATE usuarios SET admin_cargo = ${cargoValido(b.cargo)} WHERE id = ${id}`);
    if (b.ativo !== undefined) await db.execute(sql`UPDATE usuarios SET ativo = ${Boolean(b.ativo)} WHERE id = ${id}`);
    if (b.permissoes !== undefined) {
      const permissoes = JSON.stringify(sanitizarPermissoes(b.permissoes));
      await db.execute(sql`UPDATE usuarios SET admin_permissoes = ${permissoes}::jsonb WHERE id = ${id}`);
    }
    if (b.senha !== undefined && b.senha !== "") {
      const senha = String(b.senha);
      if (senha.length < 8) return res.status(400).json({ error: "senha_curta", message: "A senha precisa ter pelo menos 8 caracteres." });
      await db.execute(sql`UPDATE usuarios SET senha_hash = ${await hashSenha(senha)} WHERE id = ${id}`);
    }
    const [r] = (await db.execute(sql`
      SELECT id, nome, email, ativo, admin_cargo, admin_permissoes, criado_em FROM usuarios WHERE id = ${id}
    `)).rows as any[];
    return res.json(linha(r));
  } catch (err) {
    console.error("funcionarios PATCH:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "invalid_id" });
    const out = (await db.execute(sql`DELETE FROM usuarios WHERE id = ${id} AND papel = 'funcionario' RETURNING id`)).rows;
    if (!out.length) return res.status(404).json({ error: "not_found", message: "Funcionário não encontrado." });
    return res.json({ ok: true, id });
  } catch (err: any) {
    if (err?.code === "23503" || /foreign key/i.test(String(err?.cause?.message || err?.message || ""))) {
      return res.status(409).json({ error: "em_uso", message: "Este funcionário tem registros no sistema. Desative em vez de excluir." });
    }
    console.error("funcionarios DELETE:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

export default router;
