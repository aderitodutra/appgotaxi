export const FORMAS_DIRETAS_CARTAO = ["maquininha", "credito", "debito", "cartao", "vr", "sodexo"];

// Expressão SQL (texto) que diz se o profissional aceita a forma de pagamento direta pedida.
// formaExpr: coluna (ex.: "cs.forma_pagamento") ou literal já escapado (use formaLiteral).
export function aceitaFormaDiretaSql(formaExpr: string, alias = ""): string {
  const p = alias ? `${alias}.` : "";
  const f = `LOWER(COALESCE(${formaExpr}, ''))`;
  const cartao = FORMAS_DIRETAS_CARTAO.map(x => `'${x}'`).join(", ");
  return `(CASE
    WHEN ${f} = 'dinheiro' THEN COALESCE(${p}aceita_dinheiro, true)
    WHEN ${f} IN ('pix', 'pix_direto') THEN COALESCE(${p}aceita_pix_direto, true)
    WHEN ${f} IN (${cartao}) THEN COALESCE(${p}aceita_cartao_direto, true)
    ELSE true END)`;
}

export function formaLiteral(v: unknown): string {
  return `'${String(v ?? "").replace(/'/g, "''")}'`;
}
