// Corrida paga com Carteira: o dinheiro já está na conta Mercado Pago da GoTaxi.
// Divisão: taxa do app (percentual_repasse, padrão 3%) + 1% Mercado Pago; o resto vai para o saldo do profissional.
export const TAXA_MERCADO_PAGO_CARTEIRA_PCT = 1;

export function pctApp(percentualRepasse: unknown): number {
  const n = Number(percentualRepasse);
  return Math.min(100, Math.max(0, Number.isFinite(n) && n > 0 ? n : 3));
}

export function divisaoCarteira(grossCents: number, percentualRepasse: unknown) {
  const appCents = Math.round(grossCents * pctApp(percentualRepasse) / 100);
  const mercadoPagoCents = Math.min(grossCents - appCents, Math.round(grossCents * TAXA_MERCADO_PAGO_CARTEIRA_PCT / 100));
  return { appCents, mercadoPagoCents, feeCents: appCents + mercadoPagoCents, profissionalCents: grossCents - appCents - mercadoPagoCents };
}

/** Quanto o profissional fica de um serviço finalizado e quanto vai para a GoTaxi (app + Mercado Pago). */
export function liquidoServico(valor: unknown, paymentSource: unknown, percentualRepasse: unknown, isento = false) {
  const bruto = Number(valor) || 0;
  if (isento) return { bruto, taxa_app: 0, taxa_mercado_pago: 0, liquido: bruto };
  const pct = pctApp(percentualRepasse);
  const taxaMp = paymentSource === "wallet" ? bruto * TAXA_MERCADO_PAGO_CARTEIRA_PCT / 100 : 0;
  const taxaApp = bruto * pct / 100;
  return { bruto, taxa_app: taxaApp, taxa_mercado_pago: taxaMp, liquido: bruto - taxaApp - taxaMp };
}
