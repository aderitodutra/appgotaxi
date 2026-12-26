import React, { useCallback, useEffect, useState } from "react";
import { Modal, View, Text, TouchableOpacity, StyleSheet, Pressable } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Feather } from "@expo/vector-icons";

const KEY = "@gotaxi_pro_camadas";

export type CamadasMapa = { transito: boolean; chamadas: boolean };
const PADRAO: CamadasMapa = { transito: true, chamadas: true };

const ouvintes = new Set<(c: CamadasMapa) => void>();

export function useCamadasMapa() {
  const [camadas, setCamadas] = useState<CamadasMapa>(PADRAO);
  useEffect(() => {
    AsyncStorage.getItem(KEY).then(raw => {
      if (raw) { try { setCamadas({ ...PADRAO, ...JSON.parse(raw) }); } catch {} }
    }).catch(() => {});
    ouvintes.add(setCamadas);
    return () => { ouvintes.delete(setCamadas); };
  }, []);
  const salvar = useCallback((c: CamadasMapa) => {
    AsyncStorage.setItem(KEY, JSON.stringify(c)).catch(() => {});
    ouvintes.forEach(fn => fn(c));
  }, []);
  return { camadas, salvar };
}

const OPCOES: { key: keyof CamadasMapa; icon: any; titulo: string; desc: string }[] = [
  { key: "chamadas", icon: "users", titulo: "Mapa de Chamadas", desc: "Regiões com mais pedidos na última hora" },
  { key: "transito", icon: "activity", titulo: "Trânsito", desc: "Ruas lentas e congestionadas" },
];

export default function CamadasMapaModal({ visivel, onFechar }: { visivel: boolean; onFechar: () => void }) {
  const { camadas, salvar } = useCamadasMapa();
  const [sel, setSel] = useState<CamadasMapa>(camadas);
  useEffect(() => { if (visivel) setSel(camadas); }, [visivel, camadas]);

  return (
    <Modal visible={visivel} transparent animationType="slide" onRequestClose={onFechar}>
      <Pressable style={s.fundo} onPress={onFechar} />
      <View style={s.sheet}>
        <TouchableOpacity style={s.fechar} onPress={onFechar} hitSlop={12}>
          <Feather name="x" size={26} color="#111" />
        </TouchableOpacity>
        <Text style={s.titulo}>Ver informações</Text>
        {OPCOES.map(o => (
          <TouchableOpacity key={o.key} style={s.linha} activeOpacity={0.7}
            onPress={() => setSel(v => ({ ...v, [o.key]: !v[o.key] }))}>
            <Feather name={o.icon} size={22} color="#111" />
            <View style={{ flex: 1 }}>
              <Text style={s.linhaTitulo}>{o.titulo}</Text>
              <Text style={s.linhaDesc}>{o.desc}</Text>
            </View>
            <View style={[s.check, sel[o.key] && s.checkOn]}>
              {sel[o.key] && <Feather name="check" size={18} color="#FFF" />}
            </View>
          </TouchableOpacity>
        ))}
        <TouchableOpacity style={s.confirmar} activeOpacity={0.85} onPress={() => { salvar(sel); onFechar(); }}>
          <Text style={s.confirmarTxt}>Confirmar</Text>
        </TouchableOpacity>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  fundo: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)" },
  sheet: { backgroundColor: "#FFF", borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 24, paddingBottom: 32, gap: 6 },
  fechar: { alignSelf: "flex-end" },
  titulo: { fontSize: 22, fontWeight: "800", color: "#111", marginBottom: 10 },
  linha: { flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 16 },
  linhaTitulo: { fontSize: 16, fontWeight: "600", color: "#111" },
  linhaDesc: { fontSize: 12, color: "#6B7280", marginTop: 2 },
  check: { width: 28, height: 28, borderRadius: 7, borderWidth: 2, borderColor: "#111", alignItems: "center", justifyContent: "center" },
  checkOn: { backgroundColor: "#111" },
  confirmar: { marginTop: 14, backgroundColor: "#FFD600", borderRadius: 16, paddingVertical: 16, alignItems: "center" },
  confirmarTxt: { fontSize: 17, fontWeight: "800", color: "#111" },
});
