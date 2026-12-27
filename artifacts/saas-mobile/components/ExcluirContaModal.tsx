import React, { useState } from "react";
import { Modal, View, Text, TextInput, TouchableOpacity, ActivityIndicator, StyleSheet, KeyboardAvoidingView, Platform } from "react-native";

type Props = {
  visible: boolean;
  campo: "senha" | "PIN";
  onClose: () => void;
  onConfirm: (valor: string) => Promise<{ ok: boolean; error?: string }>;
};

export default function ExcluirContaModal({ visible, campo, onClose, onConfirm }: Props) {
  const [valor, setValor] = useState("");
  const [erro, setErro] = useState("");
  const [enviando, setEnviando] = useState(false);

  const fechar = () => { if (enviando) return; setValor(""); setErro(""); onClose(); };
  const confirmar = async () => {
    if (!valor.trim()) { setErro(`Digite sua ${campo}.`); return; }
    setEnviando(true); setErro("");
    const r = await onConfirm(valor.trim());
    setEnviando(false);
    if (r.ok) { setValor(""); return; }
    setErro(r.error || "Não foi possível excluir a conta.");
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={fechar}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.overlay}>
        <View style={s.box}>
          <Text style={s.titulo}>Excluir conta</Text>
          <Text style={s.texto}>
            Seus dados pessoais serão apagados e você não poderá mais entrar com esta conta. Essa ação não pode ser desfeita.
            O histórico de pagamentos é mantido pelo prazo exigido por lei.
          </Text>
          <TextInput
            style={s.input}
            value={valor}
            onChangeText={setValor}
            placeholder={`Confirme sua ${campo}`}
            placeholderTextColor="#94A3B8"
            secureTextEntry
            keyboardType={campo === "PIN" ? "number-pad" : "default"}
            editable={!enviando}
          />
          {erro ? <Text style={s.erro}>{erro}</Text> : null}
          <View style={s.botoes}>
            <TouchableOpacity style={[s.btn, s.cancelar]} onPress={fechar} disabled={enviando}>
              <Text style={s.cancelarTxt}>Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[s.btn, s.excluir]} onPress={confirmar} disabled={enviando}>
              {enviando ? <ActivityIndicator color="#FFF" /> : <Text style={s.excluirTxt}>Excluir</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const s = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: "#000000AA", justifyContent: "center", padding: 24 },
  box: { backgroundColor: "#FFF", borderRadius: 18, padding: 20 },
  titulo: { fontSize: 18, fontWeight: "800", color: "#B91C1C", marginBottom: 8 },
  texto: { fontSize: 14, color: "#334155", lineHeight: 20, marginBottom: 14 },
  input: { borderWidth: 1, borderColor: "#CBD5E1", borderRadius: 12, paddingHorizontal: 14, height: 48, fontSize: 15, color: "#0F172A" },
  erro: { color: "#DC2626", fontSize: 13, marginTop: 8 },
  botoes: { flexDirection: "row", gap: 10, marginTop: 16 },
  btn: { flex: 1, height: 48, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  cancelar: { backgroundColor: "#F1F5F9" },
  cancelarTxt: { fontSize: 15, fontWeight: "600", color: "#334155" },
  excluir: { backgroundColor: "#DC2626" },
  excluirTxt: { fontSize: 15, fontWeight: "700", color: "#FFF" },
});
