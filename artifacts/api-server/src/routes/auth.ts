import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { usuariosTable, empresasTable } from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";
import multer from "multer";
import { randomBytes } from "node:crypto";
import path from "path";
import fs from "fs";
import { uploadImageToGCS } from "../lib/uploadImage";
import { issueCustomerToken, verifyCustomerToken } from "../lib/customerToken";
import { normalizarTelefone, telefoneNormalizadoSql } from "../lib/telefone";
import { ensureViagemSchema, normalizarGenero } from "../lib/viagemMulher";

const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads");
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Apenas imagens são aceitas"));
  },
});

const router: IRouter = Router();

router.post("/login", async (req, res) => {
  try {
    const { email, senha } = req.body;
    if (!email || !senha) {
      return res.status(400).json({ error: "bad_request", message: "Email e senha são obrigatórios" });
    }

    const usuario = await db.select().from(usuariosTable).where(eq(usuariosTable.email, email)).limit(1);
    if (!usuario[0]) {
      return res.status(401).json({ error: "unauthorized", message: "Credenciais inválidas" });
    }

    const empresa = await db.select().from(empresasTable).where(eq(empresasTable.id, usuario[0].empresaId)).limit(1);

    const token = usuario[0].papel === "cliente"
      ? issueCustomerToken(usuario[0].id)
      : Buffer.from(`${usuario[0].id}:${usuario[0].empresaId}:${Date.now()}`).toString("base64");

    return res.json({
      token,
      usuario: {
        id: usuario[0].id,
        nome: usuario[0].nome,
        email: usuario[0].email,
        telefone: usuario[0].telefone,
        avatar: usuario[0].avatar,
        papel: usuario[0].papel,
        empresaId: usuario[0].empresaId,
        ativo: usuario[0].ativo,
        criadoEm: usuario[0].criadoEm.toISOString(),
      },
      empresa: empresa[0] ? {
        id: empresa[0].id,
        nome: empresa[0].nome,
        codigo: empresa[0].codigo,
        logo: empresa[0].logo,
        corPrimaria: empresa[0].corPrimaria,
        plano: empresa[0].plano,
        modulosAtivos: empresa[0].modulosAtivos,
        ativo: empresa[0].ativo,
        criadoEm: empresa[0].criadoEm.toISOString(),
      } : null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error", message: "Erro interno" });
  }
});

router.patch("/cliente-perfil", async (req, res) => {
  try {
    const { token, nome, telefone, novaSenha, endereco, formaPagamento } = req.body;
    if (!token) return res.status(401).json({ error: "unauthorized", message: "Token obrigatório" });
    const userId = verifyCustomerToken(token);
    if (!userId) return res.status(401).json({ error: "unauthorized", message: "Token inválido ou expirado" });
    const [conta] = await db.select({ ativo: usuariosTable.ativo }).from(usuariosTable).where(eq(usuariosTable.id, userId)).limit(1);
    if (!conta || conta.ativo === false) return res.status(401).json({ error: "unauthorized", message: "Conta excluída ou desativada" });

    await ensureViagemSchema();
    let generoDefinido = false;
    if (req.body.genero !== undefined) {
      const genero = normalizarGenero(req.body.genero);
      if (!genero) return res.status(400).json({ error: "bad_request", message: "Escolha Feminino ou Masculino" });
      const atual = (await db.execute(sql`SELECT genero FROM usuarios WHERE id = ${userId}`)).rows[0] as any;
      if (atual?.genero && atual.genero !== genero) {
        return res.status(409).json({ error: "conflict", message: "O gênero já foi definido. Para alterar, fale com o suporte." });
      }
      await db.execute(sql`UPDATE usuarios SET genero = ${genero} WHERE id = ${userId} AND genero IS NULL`);
      generoDefinido = true;
    }

    const drizzleUpdates: Record<string, string | null> = {};
    const [atual] = await db.select({ nome: usuariosTable.nome }).from(usuariosTable).where(eq(usuariosTable.id, userId)).limit(1);
    if (nome?.trim() && nome.trim() !== atual?.nome) {
      const nomeLimpo = nomeClienteValido(nome);
      if (!nomeLimpo) return res.status(400).json({ error: "bad_request", message: MSG_NOME_INVALIDO });
      drizzleUpdates.nome = nomeLimpo;
    }
    if (telefone) drizzleUpdates.telefone = normalizarTelefone(telefone);
    if (novaSenha && novaSenha.length >= 4) drizzleUpdates.senhaHash = novaSenha;
    if (endereco !== undefined) drizzleUpdates.endereco = endereco || null;
    if (formaPagamento !== undefined) drizzleUpdates.formaPagamento = formaPagamento || null;

    if (Object.keys(drizzleUpdates).length === 0 && !generoDefinido) {
      return res.status(400).json({ error: "bad_request", message: "Nenhum campo para atualizar" });
    }

    if (drizzleUpdates.telefone) {
      const existing = await db.select().from(usuariosTable).where(sql`${telefoneNormalizadoSql("telefone")} = ${drizzleUpdates.telefone}`).limit(1);
      if (existing[0] && existing[0].id !== userId) {
        return res.status(400).json({ error: "conflict", message: "Telefone já usado por outra conta" });
      }
    }

    if (Object.keys(drizzleUpdates).length > 0) {
      await db.update(usuariosTable).set(drizzleUpdates as any).where(eq(usuariosTable.id, userId));
    }
    const generoRow = (await db.execute(sql`SELECT genero FROM usuarios WHERE id = ${userId}`)).rows[0] as any;

    const [updated] = await db.select().from(usuariosTable).where(eq(usuariosTable.id, userId)).limit(1);
    return res.json({
      usuario: {
        id: updated.id,
        nome: updated.nome,
        telefone: updated.telefone,
        avatar: updated.avatar,
        endereco: updated.endereco,
        forma_pagamento: updated.formaPagamento,
        genero: generoRow?.genero ?? null,
      }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error", message: "Erro interno" });
  }
});

router.get("/cliente-validar", async (req, res) => {
  try {
    const token = String(req.query.token || "");
    if (!token) return res.status(401).json({ error: "unauthorized", message: "Token ausente" });
    const userId = verifyCustomerToken(token);
    if (!userId) return res.status(401).json({ error: "unauthorized", message: "Token inválido ou expirado" });
    if (!userId || userId <= 0) return res.status(401).json({ error: "unauthorized" });
    const [usuario] = await db.select().from(usuariosTable).where(eq(usuariosTable.id, userId)).limit(1);
    if (!usuario || usuario.papel !== "cliente") return res.status(401).json({ error: "unauthorized", message: "Cadastro não encontrado" });
    await ensureViagemSchema();
    const refRow = (await db.execute(sql`
      SELECT u.codigo_referral, u.genero, EXISTS(SELECT 1 FROM afiliados a WHERE a.usuario_id = u.id) AS is_afiliado
      FROM usuarios u WHERE u.id = ${usuario.id}
    `)).rows[0] as any;
    return res.json({
      ok: true,
      usuario: {
        id: usuario.id,
        nome: usuario.nome,
        telefone: usuario.telefone,
        avatar: usuario.avatar,
        endereco: usuario.endereco,
        forma_pagamento: usuario.formaPagamento,
        codigo_referral: refRow?.codigo_referral ?? null,
        is_afiliado: !!refRow?.is_afiliado,
        genero: refRow?.genero ?? null,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error" });
  }
});

router.post("/cliente-login", async (req, res) => {
  try {
    const { telefone, senha } = req.body;
    if (!telefone || !senha) {
      return res.status(400).json({ error: "bad_request", message: "Telefone e senha são obrigatórios" });
    }
    const num = normalizarTelefone(telefone);
    const [usuario] = await db.select().from(usuariosTable)
      .where(sql`${telefoneNormalizadoSql("telefone")} = ${num} AND papel = 'cliente'`)
      .limit(1);
    if (!usuario || usuario.papel !== "cliente") {
      return res.status(401).json({ error: "unauthorized", message: "Telefone não encontrado" });
    }
    if (usuario.senhaHash !== senha) {
      return res.status(401).json({ error: "unauthorized", message: "Senha incorreta" });
    }
    const token = issueCustomerToken(usuario.id);
    await ensureViagemSchema();
    const referralRow = (await db.execute(sql`
      SELECT u.codigo_referral, u.genero, EXISTS(SELECT 1 FROM afiliados a WHERE a.usuario_id = u.id) AS is_afiliado
      FROM usuarios u WHERE u.id = ${usuario.id}
    `)).rows[0] as any;
    return res.json({
      token,
      usuario: {
        id: usuario.id,
        nome: usuario.nome,
        telefone: usuario.telefone,
        avatar: usuario.avatar,
        endereco: usuario.endereco,
        forma_pagamento: usuario.formaPagamento,
        codigo_referral: referralRow?.codigo_referral ?? null,
        is_afiliado: !!referralRow?.is_afiliado,
        genero: referralRow?.genero ?? null,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error", message: "Erro interno" });
  }
});

async function ensureUsuariosReferral() {
  try {
    await db.execute(sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS codigo_referral VARCHAR(20) UNIQUE`);
    await db.execute(sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS indicado_por VARCHAR(20)`);
    await db.execute(sql`
      UPDATE usuarios SET
        codigo_referral = UPPER(LEFT(REGEXP_REPLACE(nome, '[^A-Za-z0-9]', '', 'g'), 4)) || LPAD(id::text, 4, '0')
      WHERE codigo_referral IS NULL
    `);
  } catch (_) {}
}

const MSG_NOME_INVALIDO = "Informe seu nome e sobrenome reais, só com letras.";

function nomeClienteValido(nome: unknown): string | null {
  if (typeof nome !== "string") return null;
  const limpo = nome.normalize("NFC").trim().replace(/\s+/g, " ");
  if (limpo.length < 5 || limpo.length > 80) return null;
  if (!/^[\p{L}' .-]+$/u.test(limpo)) return null;
  const palavras = limpo.split(" ").map((p) => p.replace(/[' .-]/g, "")).filter(Boolean);
  if (palavras.filter((p) => p.length >= 2).length < 2) return null;
  for (const p of palavras) {
    const base = p.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    if (/(.)\1\1/.test(base)) return null;
    if (base.length >= 3 && !/[aeiouy]/.test(base)) return null;
  }
  return limpo;
}

function gerarCodigoReferralU(nome: string, id: number): string {
  const prefix = (nome || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4) || "GT";
  return `${prefix}${String(id).padStart(4, "0")}`;
}

// Exclusão de conta pelo próprio cliente (exigida pela App Store e pelo Google Play).
// Os dados pessoais são apagados; pedidos e pagamentos ficam anônimos para fins legais/fiscais.
router.post("/cliente-excluir-conta", async (req, res) => {
  try {
    const { token, senha } = req.body;
    const userId = verifyCustomerToken(token);
    if (!userId) return res.status(401).json({ error: "unauthorized", message: "Sessão expirada. Entre novamente." });
    if (!senha) return res.status(400).json({ error: "bad_request", message: "Digite sua senha." });
    const [usuario] = await db.select().from(usuariosTable).where(eq(usuariosTable.id, userId)).limit(1);
    if (!usuario || usuario.papel !== "cliente") return res.status(404).json({ error: "not_found", message: "Cadastro não encontrado" });
    if (usuario.senhaHash !== String(senha)) return res.status(401).json({ error: "unauthorized", message: "Senha incorreta" });
    await db.execute(sql`
      UPDATE usuarios SET
        nome = 'Conta excluída',
        email = ${`excluido-${userId}@excluido.gotaxi.com.br`},
        telefone = NULL, avatar = NULL, endereco = NULL,
        senha_hash = ${randomBytes(24).toString("hex")},
        ativo = false
      WHERE id = ${userId}
    `);
    await db.execute(sql`DELETE FROM customer_mercado_pago_cards WHERE customer_id = ${userId}`).catch(() => {});
    await db.execute(sql`UPDATE push_tokens SET ativo = false, usuario_id = NULL WHERE usuario_id = ${userId}`).catch(() => {});
    return res.json({ ok: true });
  } catch (err) {
    console.error("[cliente-excluir-conta]", err);
    return res.status(500).json({ error: "server_error", message: "Não foi possível excluir a conta" });
  }
});

router.post("/cliente-register", async (req, res) => {
  try {
    const { nome, telefone, senha, indicado_por } = req.body;
    const genero = normalizarGenero(req.body.genero);
    if (!nome || !telefone || !senha) {
      return res.status(400).json({ error: "bad_request", message: "Dados obrigatórios ausentes" });
    }
    if (senha.length < 4) {
      return res.status(400).json({ error: "bad_request", message: "Senha deve ter ao menos 4 caracteres" });
    }
    const nomeLimpo = nomeClienteValido(nome);
    if (!nomeLimpo) return res.status(400).json({ error: "bad_request", message: MSG_NOME_INVALIDO });
    await ensureUsuariosReferral();
    await ensureViagemSchema();
    const num = normalizarTelefone(telefone);
    if (num.length < 8) {
      return res.status(400).json({ error: "bad_request", message: "Telefone inválido" });
    }
    const existing = await db.select().from(usuariosTable).where(sql`${telefoneNormalizadoSql("telefone")} = ${num}`).limit(1);
    if (existing[0]) {
      return res.status(409).json({ error: "conflict", message: "Telefone já cadastrado" });
    }
    const [novoUsuario] = await db.insert(usuariosTable).values({
      nome: nomeLimpo,
      email: `${num}@cliente.gotaxi`,
      senhaHash: senha,
      telefone: num,
      empresaId: 1,
      papel: "cliente",
      ativo: true,
    }).returning();
    const codigo_referral = gerarCodigoReferralU(novoUsuario.nome, novoUsuario.id);
    await db.execute(sql`UPDATE usuarios SET codigo_referral = ${codigo_referral}, indicado_por = ${indicado_por || null} WHERE id = ${novoUsuario.id} AND codigo_referral IS NULL`);
    if (genero) await db.execute(sql`UPDATE usuarios SET genero = ${genero} WHERE id = ${novoUsuario.id}`);
    const token = issueCustomerToken(novoUsuario.id);
    return res.status(201).json({
      token,
      usuario: {
        id: novoUsuario.id,
        nome: novoUsuario.nome,
        telefone: novoUsuario.telefone,
        avatar: novoUsuario.avatar,
        endereco: novoUsuario.endereco,
        forma_pagamento: novoUsuario.formaPagamento,
        codigo_referral,
        is_afiliado: false,
        genero,
      },
    });
  } catch (err: any) {
    if (err?.cause?.code === "23505" || err?.code === "23505") {
      return res.status(409).json({ error: "conflict", message: "Telefone já cadastrado" });
    }
    console.error(err);
    return res.status(500).json({ error: "server_error", message: "Erro interno" });
  }
});

router.post("/register", async (req, res) => {
  try {
    const { nome, email, senha, telefone, empresaId } = req.body;
    if (!nome || !email || !senha || !empresaId) {
      return res.status(400).json({ error: "bad_request", message: "Dados obrigatórios ausentes" });
    }

    const existing = await db.select().from(usuariosTable).where(eq(usuariosTable.email, email)).limit(1);
    if (existing[0]) {
      return res.status(400).json({ error: "conflict", message: "Email já cadastrado" });
    }

    const [novoUsuario] = await db.insert(usuariosTable).values({
      nome,
      email,
      senhaHash: senha,
      telefone: telefone || null,
      empresaId: Number(empresaId),
      papel: "cliente",
      ativo: true,
    }).returning();

    const empresa = await db.select().from(empresasTable).where(eq(empresasTable.id, novoUsuario.empresaId)).limit(1);
    const token = issueCustomerToken(novoUsuario.id);

    return res.status(201).json({
      token,
      usuario: {
        ...novoUsuario,
        criadoEm: novoUsuario.criadoEm.toISOString(),
      },
      empresa: empresa[0] ? { ...empresa[0], criadoEm: empresa[0].criadoEm.toISOString() } : null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error", message: "Erro interno" });
  }
});

// ── POST /api/auth/cliente-avatar — upload avatar ────────────────────────────
router.post("/cliente-avatar", avatarUpload.single("avatar"), async (req: any, res: any) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(401).json({ error: "unauthorized", message: "Token obrigatório" });
    const userId = verifyCustomerToken(token);
    if (!userId) return res.status(401).json({ error: "unauthorized", message: "Token inválido ou expirado" });

    if (!req.file) return res.status(400).json({ error: "bad_request", message: "Nenhuma imagem enviada" });

    const avatarPath = await uploadImageToGCS(req.file.buffer, req.file.originalname, "avatares");

    await db.update(usuariosTable).set({ avatar: avatarPath } as any).where(eq(usuariosTable.id, userId));
    return res.json({ avatar: avatarPath });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "server_error", message: "Erro interno" });
  }
});

export default router;
