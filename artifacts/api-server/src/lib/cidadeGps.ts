import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

// Descobre cidade/UF pela posição do GPS (Google; reserva: OpenStreetMap).
export async function cidadePorGps(lat: number, lng: number): Promise<{ cidade: string; estado: string | null } | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  const key = process.env.GOOGLE_MAPS_SERVER_KEY || process.env.GOOGLE_MAPS_KEY || "";
  if (key) {
    try {
      const params = new URLSearchParams({ latlng: `${lat},${lng}`, key, language: "pt-BR", result_type: "administrative_area_level_2|locality" });
      const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${params}`);
      const j: any = await r.json();
      const comps: any[] = j?.results?.[0]?.address_components ?? [];
      const cidade = comps.find(c => c.types?.includes("administrative_area_level_2"))?.long_name
        || comps.find(c => c.types?.includes("locality"))?.long_name;
      const uf = comps.find(c => c.types?.includes("administrative_area_level_1"))?.short_name;
      if (cidade) return { cidade, estado: uf ? String(uf).toUpperCase().slice(0, 2) : null };
    } catch (e) { console.error("[cidadeGps] google:", e); }
  }
  try {
    const params = new URLSearchParams({ lat: String(lat), lon: String(lng), format: "json", zoom: "10", "accept-language": "pt-BR" });
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?${params}`, {
      headers: { "User-Agent": "GoTaxi-App/1.0 (gotaxiplus.replit.app)" },
    });
    const a: any = ((await r.json()) as any)?.address ?? {};
    const cidade = a.city || a.town || a.municipality || a.village;
    const iso = String(a["ISO3166-2-lvl4"] || "");
    if (cidade) return { cidade, estado: iso.startsWith("BR-") ? iso.slice(3, 5) : null };
  } catch (e) { console.error("[cidadeGps] osm:", e); }
  return null;
}

const comCidade = new Set<number>();
const tentativa = new Map<number, number>();
const INTERVALO_TENTATIVA_MS = 30 * 60 * 1000;

// Grava a cidade só quando estiver vazia; no máximo 1 tentativa a cada 30 min por profissional.
export async function preencherCidadeSeVazia(motoristaId: number, lat: number, lng: number): Promise<void> {
  if (!motoristaId || comCidade.has(motoristaId)) return;
  const ultima = tentativa.get(motoristaId) ?? 0;
  if (Date.now() - ultima < INTERVALO_TENTATIVA_MS) return;
  tentativa.set(motoristaId, Date.now());
  try {
    const r = await db.execute(sql`SELECT cidade FROM motoristas_app WHERE id = ${motoristaId} LIMIT 1`);
    if (String((r.rows[0] as any)?.cidade ?? "").trim()) { comCidade.add(motoristaId); return; }
    const local = await cidadePorGps(Number(lat), Number(lng));
    if (!local) return;
    await db.execute(sql`UPDATE motoristas_app SET cidade = ${local.cidade},
      estado = COALESCE(${local.estado}, NULLIF(TRIM(estado), ''))
      WHERE id = ${motoristaId} AND COALESCE(TRIM(cidade), '') = ''`);
    comCidade.add(motoristaId);
  } catch (e) { console.error("[cidadeGps] preencher:", e); }
}
