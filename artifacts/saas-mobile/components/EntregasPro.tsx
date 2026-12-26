import React, { useState } from "react";
import { View, Text, Switch, ActivityIndicator, Alert, StyleSheet } from "react-native";

const API_BASE = process.env.EXPO_PUBLIC_DOMAIN
  ? `https://${process.env.EXPO_PUBLIC_DOMAIN}/api`
  : "/api";

export default function EntregasPro({ token, valor, categorias, cor, onSalvo }: {
  token: string; valor: boolean; categorias?: { categoria_id: number; categoria_nome: string }[]; cor: string; onSalvo: (v: boolean) => void;
}) {
  const [salvando, setSalvando] = useState(false);

  const salvar = async (v: boolean) => {
    setSalvando(true);
    try {
      const res = await fetch(`${API_BASE}/motorista-app/preferencias`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ aceita_entregas: v }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { Alert.alert("Erro", data.message || "Não foi possível salvar."); return; }
      onSalvo(data.aceita_entregas === true);
    } catch {
      Alert.alert("Erro", "Sem conexão.");
    } finally {
      setSalvando(false);
    }
  };

  return (
    <View style={st.card}>
      <Text style={st.titulo}>Preferências de solicitações</Text>
      <Text style={st.sub}>Selecione quais tipos de solicitação você quer receber</Text>
      {(categorias || []).map(c => (
        <View key={c.categoria_id} style={st.linha}>
          <Text style={st.nome}>{c.categoria_nome}</Text>
          <Text style={[st.fixo, { color: cor }]}>Ativa</Text>
        </View>
      ))}
      <View style={st.linha}>
        <View style={{ flex: 1 }}>
          <Text style={st.nome}>Entregas</Text>
          <Text style={st.sub}>Receber também entregas de pacotes e de lojas perto de você.</Text>
        </View>
        {salvando ? <ActivityIndicator color={cor} /> : (
          <Switch value={valor} onValueChange={salvar} trackColor={{ true: cor, false: "#333" }} thumbColor="#FFF" />
        )}
      </View>
      <Text style={st.nota}>As categorias de corrida seguem o seu veículo (Menu → Veículo). As formas de pagamento continuam as mesmas.</Text>
    </View>
  );
}

const st = StyleSheet.create({
  card: { backgroundColor: "#1A1A1A", borderRadius: 16, padding: 16, gap: 10 },
  titulo: { fontSize: 14, fontWeight: "800", color: "#FFF" },
  sub: { fontSize: 12, color: "#888", marginTop: 2 },
  linha: { flexDirection: "row", alignItems: "center", gap: 12, borderWidth: 1.5, borderColor: "#2A2A2A", borderRadius: 14, padding: 14 },
  nome: { flex: 1, fontSize: 15, fontWeight: "700", color: "#FFF" },
  fixo: { fontSize: 12, fontWeight: "700" },
  nota: { fontSize: 12, color: "#666", marginTop: 4, lineHeight: 17 },
});
