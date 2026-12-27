// Divisão de serviços pagos pelo app:
// - Carteira: o dinheiro está na conta Mercado Pago da GoTaxi → 3% app + 1% Mercado Pago, 96% motorista.
// - Pix pelo app (split direto na conta do motorista): 3% app + 1% MP → 96%.
// - Cartão salvo: cobrado na conta Mercado Pago da GoTaxi → 3% app + 5% MP, 92% no saldo do motorista.
// Os dois já descontam a taxa do app na hora, então não entram no repasse semanal.
export const TAXA_MERCADO_PAGO_CARTEIRA_PCT = 1;
export const TAXA_MERCADO_PAGO_CARTAO_PCT = 5;
export const TAXA_MERCADO_PAGO_PIX_PCT = 1;
export const FONTES_PAGAS_PELO_APP = ["wallet", "mercado_pago"] as const;

export function taxaMercadoPagoPct(paymentSource: unknown, metodo?: unknown): number {
  if (paymentSource === "wallet") return TAXA_MERCADO_PAGO_CARTEIRA_PCT;
  if (paymentSource === "mercado_pago") return metodo === "pix" ? TAXA_MERCADO_PAGO_PIX_PCT : TAXA_MERCADO_PAGO_CARTAO_PCT;
  return 0;
}

export function pctApp(percentualRepasse: unknown): number {
  const n = Number(percentualRepasse);
  return Math.min(100, Math.max(0, Number.isFinite(n) && n > 0 ? n : 3));
}

/** appCents usa o percentual informado; mercadoPagoCents depende da forma de pagamento. */
export function divisaoServico(grossCents: number, paymentSource: unknown, percentualRepasse: unknown, metodo?: unknown) {
  const appCents = Math.round(grossCents * pctApp(percentualRepasse) / 100);
  const mercadoPagoCents = Math.min(grossCents - appCents, Math.round(grossCents * taxaMercadoPagoPct(paymentSource, metodo) / 100));
  return { appCents, mercadoPagoCents, profissionalCents: grossCents - appCents - mercadoPagoCents };
}

export function divisaoCarteira(grossCents: number, percentualRepasse: unknown) {
  const d = divisaoServico(grossCents, "wallet", percentualRepasse);
  return { ...d, feeCents: d.appCents + d.mercadoPagoCents };
}

/** Quanto o profissional fica de um serviço finalizado e quanto vai para a GoTaxi e o Mercado Pago. */
export function liquidoServico(valor: unknown, paymentSource: unknown, percentualRepasse: unknown, isento = false, metodo?: unknown) {
  const bruto = Number(valor) || 0;
  if (isento) return { bruto, taxa_app: 0, taxa_mercado_pago: 0, liquido: bruto };
  const taxaApp = bruto * pctApp(percentualRepasse) / 100;
  const taxaMp = bruto * taxaMercadoPagoPct(paymentSource, metodo) / 100;
  return { bruto, taxa_app: taxaApp, taxa_mercado_pago: taxaMp, liquido: bruto - taxaApp - taxaMp };
}
