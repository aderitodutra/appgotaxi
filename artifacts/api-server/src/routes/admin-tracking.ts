import { Router } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { preencherCidadeSeVazia } from "../lib/cidadeGps";

const router = Router();

const SEGMENTOS: Record<string, string[]> = {
  motoristas: ["motorista"],
};

const ON = sql`(online IS TRUE AND ultimo_ping > NOW() - INTERVAL '3 minutes')`;
const naoExcluido = sql`COALESCE(telefone, '') NOT LIKE 'excluido-%'`;
const chaveCidade = sql`LOWER(TRIM(COALESCE(cidade, '')))`;
const chaveUf = sql`UPPER(TRIM(COALESCE(estado, '')))`;

function tipos(req: any) {
  const lista = SEGMENTOS[String(req.query.segmento || "motoristas")] ?? SEGMENTOS.motoristas;
  return sql.join(lista.map(t => sql`${t}`), sql`, `);
}

let preenchendo = false;
// Preenche em segundo plano a cidade de quem tem GPS mas está sem cidade (inclusive offline).
async function preencherPendentes() {
  if (preenchendo) return;
  preenchendo = true;
  try {
    const r = await db.execute(sql`SELECT id, lat, lng FROM motoristas_app
      WHERE COALESCE(TRIM(cidade), '') = '' AND lat IS NOT NULL AND lng IS NOT NULL
      ORDER BY ultimo_ping DESC NULLS LAST LIMIT 20`);
    for (const m of r.rows as any[]) {
      await preencherCidadeSeVazia(Number(m.id), Number(m.lat), Number(m.lng));
      await new Promise(ok => setTimeout(ok, 1100));
    }
  } catch (e) { console.error("[admin/tracking] preencher:", e); }
  finally { preenchendo = false; }
}

// GET /api/admin/tracking/maps-key
router.get("/maps-key", (_req, res) => {
  res.json({ key: process.env.GOOGLE_MAPS_WEB_KEY || process.env.GOOGLE_MAPS_KEY || "" });
});

// GET /api/admin/tracking/cidades?segmento=motoristas
router.get("/cidades", async (req, res) => {
  try {
    preencherPendentes();
    const r = await db.execute(sql`
      SELECT ${chaveCidade} AS chave, ${chaveUf} AS uf,
             MAX(TRIM(cidade)) AS cidade,
             COUNT(*) AS total,
             COUNT(*) FILTER (WHERE ${ON}) AS on,
             COUNT(*) FILTER (WHERE lat IS NOT NULL AND lng IS NOT NULL) AS com_gps
      FROM motoristas_app
      WHERE tipo_profissional IN (${tipos(req)}) AND ${naoExcluido}
      GROUP BY 1, 2
      ORDER BY (${chaveCidade} = ''), COUNT(*) FILTER (WHERE ${ON}) DESC, COUNT(*) DESC`);
    res.json((r.rows as any[]).map(c => ({
      chave: c.chave, uf: c.uf, cidade: c.cidade || "", total: Number(c.total) || 0,
      on: Number(c.on) || 0, off: (Number(c.total) || 0) - (Number(c.on) || 0), com_gps: Number(c.com_gps) || 0,
    })));
  } catch (e) {
    console.error("[admin/tracking] cidades:", e);
    res.status(500).json({ error: "server_error" });
  }
});

// GET /api/admin/tracking/motoristas?segmento=motoristas&cidade=<chave>&uf=SP
router.get("/motoristas", async (req, res) => {
  try {
    const todas = req.query.cidade === undefined;
    const cidade = String(req.query.cidade ?? "").toLowerCase().trim();
    const uf = String(req.query.uf ?? "").toUpperCase().trim();
    const r = await db.execute(sql`
      SELECT id, nome, telefone, status, ativo, foto, lat, lng,
             FLOOR(EXTRACT(EPOCH FROM (NOW() - ultimo_ping)) / 60) AS min_sem_sinal,
             veiculo_modelo, veiculo_placa, veiculo_cor, TRIM(cidade) AS cidade, estado,
             COALESCE(lider_cidade, false) AS lider,
             ${ON} AS on
      FROM motoristas_app
      WHERE tipo_profissional IN (${tipos(req)}) AND ${naoExcluido}
        AND (${todas} OR (${chaveCidade} = ${cidade} AND ${chaveUf} = ${uf}))
      ORDER BY ${ON} DESC, ultimo_ping DESC NULLS LAST`);
    res.json((r.rows as any[]).map(m => ({
      ...m,
      lat: m.lat == null ? null : Number(m.lat),
      lng: m.lng == null ? null : Number(m.lng),
      min_sem_sinal: m.min_sem_sinal == null ? null : Math.max(0, Number(m.min_sem_sinal)),
      on: m.on === true,
    })));
  } catch (e) {
    console.error("[admin/tracking] motoristas:", e);
    res.status(500).json({ error: "server_error" });
  }
});

export default router;
