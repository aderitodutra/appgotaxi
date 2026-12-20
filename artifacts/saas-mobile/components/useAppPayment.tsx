import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import MercadoPagoCardTokenizer from "@/components/MercadoPagoCardTokenizer";
import {
  checkoutPayment, getSavedCard, getSavedCardConfig, getWalletTopupStatus,
  type CheckoutRequest, type SavedCardConfig,
} from "@/api/payments";

export type AppPaymentResult = "pago" | "pendente" | "rejeitado";
type PixState = { transactionId: number; qrCode?: string | null; qrCodeBase64?: string | null; amountCents: number };

/**
 * Pagamento pelo app (Pix, cartão salvo e Carteira) nos módulos de parceiros.
 * 1) prepare(): antes de criar o pedido, confere saldo/cartão e pede o CVV.
 * 2) pay(): depois de criar o pedido, cobra e, no Pix, mostra o QR Code até confirmar.
 */
export function useAppPayment(token?: string | null) {
  const [cardConfig, setCardConfig] = useState<SavedCardConfig | null>(null);
  const [cardId, setCardId] = useState<string | undefined>();
  const tokenResolver = useRef<((token: string | null) => void) | null>(null);
  const [pix, setPix] = useState<PixState | null>(null);
  const pixResolver = useRef<((result: AppPaymentResult) => void) | null>(null);

  const finishPix = (result: AppPaymentResult) => {
    setPix(null);
    pixResolver.current?.(result);
    pixResolver.current = null;
  };

  useEffect(() => {
    if (!pix || !token) return;
    const interval = setInterval(async () => {
      const status = await getWalletTopupStatus(token, pix.transactionId).catch(() => null);
      if (status === "approved") finishPix("pago");
      else if (status && ["rejected", "cancelled", "refunded"].includes(status)) {
        Alert.alert("Pix não concluído", "O pagamento não foi confirmado e o pedido foi cancelado.");
        finishPix("rejeitado");
      }
    }, 5000);
    return () => clearInterval(interval);
  }, [pix?.transactionId, token]);

  const closeTokenizer = (value: string | null) => {
    setCardConfig(null);
    tokenResolver.current?.(value);
    tokenResolver.current = null;
  };

  async function prepare(method: string | null, amountReais: number, walletBalanceCents: number): Promise<{ ok: boolean; paymentToken?: string }> {
    if (!token) {
      Alert.alert("Entre na sua conta", "Faça login para pagar pelo app.");
      return { ok: false };
    }
    if (method === "carteira") {
      if (walletBalanceCents < Math.round(amountReais * 100)) {
        Alert.alert("Saldo insuficiente", `Seu saldo na Carteira é R$ ${(walletBalanceCents / 100).toFixed(2)}. Recarregue ou escolha outra forma de pagamento.`);
        return { ok: false };
      }
      return { ok: true };
    }
    if (method === "cartao") {
      try {
        const card = await getSavedCard(token);
        if (!card) {
          Alert.alert("Cartão necessário", "Cadastre um cartão em Perfil > Pagamento para pagar com cartão.", [
            { text: "Agora não", style: "cancel" },
            { text: "Cadastrar", onPress: () => router.push("/cliente/perfil" as any) },
          ]);
          return { ok: false };
        }
        const config = await getSavedCardConfig(token);
        const paymentToken = await new Promise<string | null>(resolve => {
          tokenResolver.current = resolve;
          setCardId(card.cardId);
          setCardConfig(config);
        });
        return paymentToken ? { ok: true, paymentToken } : { ok: false };
      } catch (e: any) {
        Alert.alert("Cartão", e?.message || "Não foi possível usar o cartão salvo.");
        return { ok: false };
      }
    }
    if (method === "pix") return { ok: true };
    Alert.alert("Forma de pagamento", "Escolha Pix, Cartão ou Carteira GoTaxi.");
    return { ok: false };
  }

  async function pay(module: CheckoutRequest["module"], referenceId: number | string, method: string, paymentToken?: string): Promise<AppPaymentResult> {
    try {
      const res = await checkoutPayment(token || "", {
        module,
        referenceId,
        paymentSource: method === "carteira" ? "wallet" : "mercado_pago",
        mercadoPagoMethod: method === "carteira" ? "wallet" : method === "cartao" ? "cartao" : "pix",
        ...(method === "cartao" && paymentToken ? { paymentToken } : {}),
      });
      if (res.status === "approved") return "pago";
      if (res.status === "rejected") {
        Alert.alert("Pagamento recusado", res.message || "O pagamento não foi autorizado. Tente outra forma de pagamento.");
        return "rejeitado";
      }
      if (method === "pix" && res.pix && res.transactionId) {
        return await new Promise<AppPaymentResult>(resolve => {
          pixResolver.current = resolve;
          setPix({ transactionId: res.transactionId!, qrCode: res.pix!.qrCode, qrCodeBase64: res.pix!.qrCodeBase64, amountCents: 0 });
        });
      }
      return "pendente";
    } catch (e: any) {
      Alert.alert("Pagamento não concluído", e?.message || "Não foi possível concluir o pagamento.");
      return "rejeitado";
    }
  }

  const element = (
    <>
      <MercadoPagoCardTokenizer
        visible={!!cardConfig}
        publicKey={cardConfig?.publicKey ?? ""}
        sandbox={cardConfig?.sandbox ?? false}
        mode="saved"
        cardId={cardId}
        onClose={() => closeTokenizer(null)}
        onToken={async value => closeTokenizer(value)}
      />
      <Modal visible={!!pix} transparent animationType="fade" onRequestClose={() => finishPix("pendente")}>
        <View style={styles.overlay}>
          <View style={styles.card}>
            <Text style={styles.title}>Pague com Pix</Text>
            <Text style={styles.text}>Abra o app do seu banco e pague o QR Code ou o código copia e cola.</Text>
            {pix?.qrCodeBase64 ? (
              <Image source={{ uri: `data:image/png;base64,${pix.qrCodeBase64}` }} style={styles.qr} />
            ) : null}
            {pix?.qrCode ? (
              <Pressable style={styles.button} onPress={async () => {
                await Clipboard.setStringAsync(String(pix.qrCode));
                Alert.alert("Copiado", "Cole o código Pix no aplicativo do seu banco.");
              }}>
                <Text style={styles.buttonText}>Copiar código Pix</Text>
              </Pressable>
            ) : null}
            <View style={styles.waiting}>
              <ActivityIndicator color="#00B1EA" />
              <Text style={styles.text}>Aguardando confirmação do pagamento...</Text>
            </View>
            <Pressable onPress={() => finishPix("pendente")}>
              <Text style={styles.link}>Fechar</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );

  return { prepare, pay, element };
}

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "center", padding: 24 },
  card: { backgroundColor: "#fff", borderRadius: 16, padding: 20, alignItems: "center", gap: 12 },
  title: { fontSize: 18, fontWeight: "700", color: "#111" },
  text: { fontSize: 13, color: "#444", textAlign: "center" },
  qr: { width: 220, height: 220 },
  button: { backgroundColor: "#00B1EA", paddingVertical: 12, paddingHorizontal: 20, borderRadius: 10, alignSelf: "stretch", alignItems: "center" },
  buttonText: { color: "#fff", fontWeight: "700" },
  waiting: { flexDirection: "row", alignItems: "center", gap: 8 },
  link: { color: "#00B1EA", fontWeight: "600", paddingVertical: 6 },
});
