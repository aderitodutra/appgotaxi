import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  View, Text, StyleSheet, TouchableOpacity, StatusBar, Alert, Platform, ScrollView,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import * as Location from "expo-location";
import MapView, { Circle, Marker, PROVIDER_GOOGLE } from "react-native-maps";
import { Feather } from "@expo/vector-icons";
import { useDestino } from "@/components/DefinirDestino";
import CamadasMapaModal, { useCamadasMapa } from "@/components/CamadasMapaPro";
import { useProAuth, PRO_COLORS, PRO_ICONS, PRO_JOB } from "@/context/ProAuthContext";

const API_BASE = process.env.EXPO_PUBLIC_DOMAIN
  ? `https://${process.env.EXPO_PUBLIC_DOMAIN}/api`
  : "/api";

const AMARELO = "#FFD600";

function fmtBRL(v: number) {
  return `R$ ${Number(v || 0).toFixed(2).replace(".", ",")}`;
}

type Ponto = { latitude: number; longitude: number };
type Chamada = { lat: number; lng: number; total: number };

function corChamada(total: number, max: number) {
  const r = max > 0 ? total / max : 0;
  if (r >= 0.66) return { fill: "rgba(239,68,68,0.35)", stroke: "rgba(239,68,68,0.6)" };
  if (r >= 0.33) return { fill: "rgba(249,115,22,0.30)", stroke: "rgba(249,115,22,0.55)" };
  return { fill: "rgba(250,204,21,0.30)", stroke: "rgba(250,204,21,0.55)" };
}

export default function ProInicio() {
  const { proUser, online, setOnline, refreshPerfil } = useProAuth();
  const [stats, setStats] = useState<any>(null);
  const [pdvCount, setPdvCount] = useState(0);
  const [posicao, setPosicao] = useState<Ponto | null>(null);
  const [seguindo, setSeguindo] = useState(true);
  const [ganhosAberto, setGanhosAberto] = useState(false);
  const [camadasVisivel, setCamadasVisivel] = useState(false);
  const [chamadas, setChamadas] = useState<Chamada[]>([]);
  const { camadas } = useCamadasMapa();
  const mapRef = useRef<MapView>(null);
  const posicaoRef = useRef<Ponto | null>(null);
  const { info: destino, carregar: carregarDestino, desligar: desligarDestino } = useDestino(proUser?.token);

  const tipo = proUser?.tipo_profissional || "motorista";
  const cor = PRO_COLORS[tipo];
  const repasse = Number(proUser?.percentual_repasse) || 3;
  const meuPct = 100 - repasse;

  const loadStats = useCallback(async () => {
    if (!proUser?.token) return;
    try {
      const res = await fetch(`${API_BASE}/motorista-app/stats`, {
        headers: { Authorization: `Bearer ${proUser.token}` },
      });
      if (res.ok) setStats(await res.json());
    } catch {}
  }, [proUser?.token]);

  const loadEntregasPdv = useCallback(async () => {
    if (!proUser?.token) return;
    try {
      const res = await fetch(`${API_BASE}/motorista-app/pdv/minhas-entregas`, {
        headers: { Authorization: `Bearer ${proUser.token}` },
      });
      if (res.ok) {
        const list = await res.json();
        setPdvCount(Array.isArray(list) ? list.length : 0);
      }
    } catch {}
  }, [proUser?.token]);

  const loadChamadas = useCallback(async () => {
    if (!proUser?.token) return;
    const p = posicaoRef.current;
    const q = p ? `?lat=${p.latitude}&lng=${p.longitude}` : "";
    try {
      const res = await fetch(`${API_BASE}/motorista-app/mapa-chamadas${q}`, {
        headers: { Authorization: `Bearer ${proUser.token}` },
      });
      if (res.ok) {
        const list = await res.json();
        setChamadas(Array.isArray(list) ? list : []);
      }
    } catch {}
  }, [proUser?.token]);

  useFocusEffect(useCallback(() => {
    carregarDestino();
    loadStats();
  }, [carregarDestino, loadStats]));

  // Poll PDV deliveries every 20s so motoboy sees new assignments without push
  useEffect(() => {
    if (!proUser?.token) return;
    loadEntregasPdv();
    const t = setInterval(loadEntregasPdv, 20000);
    return () => clearInterval(t);
  }, [proUser?.token, loadEntregasPdv]);

  useEffect(() => {
    if (!camadas.chamadas) { setChamadas([]); return; }
    loadChamadas();
    const t = setInterval(loadChamadas, 60000);
    return () => clearInterval(t);
  }, [camadas.chamadas, loadChamadas]);

  // Posição inicial do motorista
  useEffect(() => {
    let ativo = true;
    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== "granted") return;
        const ultima = await Location.getLastKnownPositionAsync().catch(() => null);
        if (ultima && ativo && !posicaoRef.current) {
          posicaoRef.current = { latitude: ultima.coords.latitude, longitude: ultima.coords.longitude };
          setPosicao(posicaoRef.current);
        }
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
        if (!ativo) return;
        posicaoRef.current = { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
        setPosicao(posicaoRef.current);
        mapRef.current?.animateCamera({ center: posicaoRef.current, zoom: 16 }, { duration: 600 });
      } catch {}
    })();
    return () => { ativo = false; };
  }, []);

  const onUserLocationChange = (e: any) => {
    const c = e?.nativeEvent?.coordinate;
    if (!c) return;
    posicaoRef.current = { latitude: c.latitude, longitude: c.longitude };
    if (seguindo) mapRef.current?.animateCamera({ center: posicaoRef.current }, { duration: 500 });
  };

  const centralizar = () => {
    setSeguindo(true);
    const p = posicaoRef.current;
    if (p) mapRef.current?.animateCamera({ center: p, zoom: 16 }, { duration: 500 });
  };

  const alternarOnline = () => {
    if (!online && tipo === "motorista" && !proUser?.foto) {
      Alert.alert("Foto obrigatória", "Envie sua foto de perfil para ficar online.", [
        { text: "Agora não", style: "cancel" },
        { text: "Enviar foto", onPress: () => router.push("/pro/(tabs)/perfil" as any) },
      ]);
      return;
    }
    setOnline(v => !v);
  };

  if (!proUser) return null;

  const hojeB = Number(stats?.hoje || 0);
  // Use server-calculated liquid (already respects food/PDV isenção). Fallback for old API.
  const hojeL = stats?.ganhos_hoje_liquido != null
    ? Number(stats.ganhos_hoje_liquido)
    : +(hojeB * meuPct / 100).toFixed(2);
  const semanaB = Number(stats?.semana || 0);
  const semanaL = stats?.ganhos_semana_liquido != null
    ? Number(stats.ganhos_semana_liquido)
    : +(semanaB * meuPct / 100).toFixed(2);
  const maxChamadas = chamadas.reduce((m, c) => Math.max(m, Number(c.total) || 0), 0);
  const regiao = posicao
    ? { ...posicao, latitudeDelta: 0.012, longitudeDelta: 0.012 }
    : { latitude: -23.5505, longitude: -46.6333, latitudeDelta: 0.2, longitudeDelta: 0.2 };

  return (
    <View style={styles.root}>
      <StatusBar barStyle="dark-content" backgroundColor="transparent" translucent />

      {Platform.OS === "web" ? (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: "#E9EEF2" }]} />
      ) : (
      <MapView
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        provider={Platform.OS === "android" ? PROVIDER_GOOGLE : undefined}
        initialRegion={regiao}
        showsUserLocation
        showsMyLocationButton={false}
        showsCompass={false}
        showsTraffic={camadas.transito}
        toolbarEnabled={false}
        onUserLocationChange={onUserLocationChange}
        onPanDrag={() => { if (seguindo) setSeguindo(false); }}
      >
        {camadas.chamadas && chamadas.map((c, i) => {
          const k = corChamada(Number(c.total), maxChamadas);
          return (
            <Circle
              key={`c${i}-${c.lat}-${c.lng}`}
              center={{ latitude: Number(c.lat), longitude: Number(c.lng) }}
              radius={550}
              fillColor={k.fill}
              strokeColor={k.stroke}
              strokeWidth={1}
            />
          );
        })}
        {camadas.chamadas && chamadas.slice(0, 15).map((c, i) => (
          <Marker
            key={`m${i}-${c.lat}-${c.lng}`}
            coordinate={{ latitude: Number(c.lat), longitude: Number(c.lng) }}
            anchor={{ x: 0.5, y: 0.5 }}
            tracksViewChanges={false}
          >
            <View style={styles.chamadaTag}>
              <Feather name="users" size={12} color="#111" />
              <Text style={styles.chamadaTagTxt}>{c.total}</Text>
            </View>
          </Marker>
        ))}
      </MapView>
      )}

      <SafeAreaView edges={["top"]} style={styles.topo} pointerEvents="box-none">
        <View style={styles.topoLinha} pointerEvents="box-none">
          <TouchableOpacity style={styles.botaoRedondo} activeOpacity={0.85}
            onPress={() => router.push("/pro/(tabs)/perfil" as any)}>
            <Feather name="menu" size={26} color="#111" />
          </TouchableOpacity>
          <TouchableOpacity style={styles.ganhosPill} activeOpacity={0.85} onPress={() => { if (!ganhosAberto) { loadStats(); refreshPerfil(); } setGanhosAberto(v => !v); }}>
            <Text style={styles.ganhosPillTxt}>{fmtBRL(hojeL)}</Text>
            <Feather name={ganhosAberto ? "chevron-up" : "chevron-down"} size={20} color="#FFF" />
          </TouchableOpacity>
          <View style={{ width: 52 }} />
        </View>

        {ganhosAberto && (
          <View style={styles.ganhosCard}>
            <ScrollView>
              <View style={styles.ganhosCab}>
                <Text style={styles.ganhosOla}>Olá, {proUser.nome.split(" ")[0]}</Text>
                {proUser.avaliacao_media ? (
                  <Text style={styles.ganhosNota}>★ {Number(proUser.avaliacao_media).toFixed(1)}</Text>
                ) : null}
              </View>
              <Text style={styles.ganhosLabel}>Seus ganhos hoje</Text>
              <Text style={[styles.ganhosValor, { color: cor }]}>{fmtBRL(hojeL)}</Text>
              <View style={styles.ganhosLinha}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.ganhosItemLabel}>Bruto</Text>
                  <Text style={styles.ganhosItemVal}>{fmtBRL(hojeB)}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.ganhosItemLabel}>Repasse GoTaxi</Text>
                  <Text style={[styles.ganhosItemVal, { color: "#EF4444" }]}>-{fmtBRL(+(hojeB - hojeL).toFixed(2))}</Text>
                </View>
              </View>
              <View style={styles.ganhosGrid}>
                {[
                  { label: "Esta semana", value: fmtBRL(semanaL), icon: "📅" },
                  { label: "Total acumulado", value: fmtBRL(+(Number(proUser.total_ganhos) * meuPct / 100).toFixed(2)), icon: "💰" },
                  { label: PRO_JOB[tipo] + " feitas", value: String(proUser.total_corridas || 0), icon: PRO_ICONS[tipo] },
                  { label: "Saldo p/ saque", value: fmtBRL(proUser.saldo || 0), icon: "🏦" },
                ].map((item, i) => (
                  <View key={i} style={styles.ganhosStat}>
                    <Text style={{ fontSize: 18 }}>{item.icon}</Text>
                    <Text style={styles.ganhosStatVal}>{item.value}</Text>
                    <Text style={styles.ganhosStatLabel}>{item.label}</Text>
                  </View>
                ))}
              </View>
              <Text style={styles.ganhosDiv}>Divisão: você {meuPct}% • GoTaxi {repasse}%</Text>
            </ScrollView>
          </View>
        )}

        {!ganhosAberto && destino?.ativo && (
          <View style={[styles.aviso, { borderColor: cor }]}>
            <TouchableOpacity style={{ flex: 1 }} activeOpacity={0.8} onPress={() => router.push("/pro/perfil" as any)}>
              <Text style={styles.avisoLabel}>📍 Indo para</Text>
              <Text style={styles.avisoTxt} numberOfLines={1}>{destino.endereco}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={desligarDestino} style={styles.destinoOff}>
              <Text style={styles.destinoOffTxt}>Desligar</Text>
            </TouchableOpacity>
          </View>
        )}

        {!ganhosAberto && pdvCount > 0 && (
          <TouchableOpacity activeOpacity={0.85} onPress={() => router.push("/pro/entregas-pdv" as any)}
            style={[styles.aviso, { borderColor: "#10B981" }]}>
            <Text style={{ fontSize: 24 }}>🛵</Text>
            <View style={{ flex: 1 }}>
              <Text style={[styles.avisoTxt, { color: "#047857" }]}>
                {pdvCount === 1 ? "Você tem 1 entrega ativa" : `Você tem ${pdvCount} entregas ativas`}
              </Text>
              <Text style={styles.avisoLabel}>Toque para ver os pedidos do restaurante</Text>
            </View>
            <View style={styles.pdvBadge}>
              <Text style={styles.pdvBadgeTxt}>{pdvCount}</Text>
            </View>
          </TouchableOpacity>
        )}
      </SafeAreaView>

      <View style={styles.lateral} pointerEvents="box-none">
        <TouchableOpacity style={styles.botaoRedondo} activeOpacity={0.85} onPress={centralizar}>
          <Feather name="crosshair" size={24} color={seguindo ? "#2563EB" : "#111"} />
        </TouchableOpacity>
        <TouchableOpacity style={styles.botaoRedondo} activeOpacity={0.85} onPress={() => setCamadasVisivel(true)}>
          <Feather name="layers" size={24} color="#111" />
        </TouchableOpacity>
      </View>

      <View style={styles.painel}>
        <View style={styles.alca} />
        <View style={styles.statusLinha}>
          <View style={[styles.statusDot, { backgroundColor: online ? "#10B981" : "#9CA3AF" }]} />
          <Text style={styles.statusTxt}>
            {online ? `Recebendo ${PRO_JOB[tipo].toLowerCase()}` : `Pronto para receber ${PRO_JOB[tipo].toLowerCase()}`}
          </Text>
        </View>
        <View style={styles.acoes}>
          <TouchableOpacity style={styles.acaoLado} activeOpacity={0.7}
            onPress={() => router.navigate({
              pathname: "/pro/(tabs)/perfil",
              params: tipo === "motorista" ? { tela: "entregas", t: String(Date.now()) } : {},
            } as any)}>
            <Feather name="sliders" size={28} color="#111" />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.conectar, online && styles.desconectar]}
            activeOpacity={0.85}
            onPress={alternarOnline}
          >
            <Text style={[styles.conectarTxt, online && { color: "#FFF" }]}>{online ? "Desconectar" : "Conectar"}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.acaoLado} activeOpacity={0.7}
            onPress={() => router.navigate("/pro/(tabs)/servicos" as any)}>
            <Feather name="clipboard" size={28} color="#111" />
          </TouchableOpacity>
        </View>
        {tipo === "motorista" && (
          <TouchableOpacity style={styles.carona} activeOpacity={0.7} onPress={() => router.push("/pro/oferecer-carona" as any)}>
            <Text style={styles.caronaTxt}>🚗 Vai viajar? Oferecer carona</Text>
            <Feather name="chevron-right" size={18} color="#7C3AED" />
          </TouchableOpacity>
        )}
      </View>

      <CamadasMapaModal visivel={camadasVisivel} onFechar={() => setCamadasVisivel(false)} />
    </View>
  );
}

const sombra = {
  shadowColor: "#000", shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.18, shadowRadius: 8, elevation: 6,
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#E5E7EB" },
  topo: { position: "absolute", top: 0, left: 0, right: 0, paddingHorizontal: 16, gap: 10 },
  topoLinha: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 8 },
  botaoRedondo: { width: 52, height: 52, borderRadius: 16, backgroundColor: "#FFF", alignItems: "center", justifyContent: "center", ...sombra },
  ganhosPill: { flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: "#0B1B3A", borderRadius: 28, paddingHorizontal: 22, paddingVertical: 12, ...sombra },
  ganhosPillTxt: { color: "#FFF", fontSize: 22, fontWeight: "900" },
  ganhosCard: { backgroundColor: "#FFF", borderRadius: 20, padding: 18, maxHeight: 420, ...sombra },
  ganhosCab: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 },
  ganhosOla: { fontSize: 18, fontWeight: "800", color: "#111" },
  ganhosNota: { fontSize: 15, fontWeight: "800", color: "#B45309" },
  ganhosLabel: { fontSize: 13, color: "#6B7280", fontWeight: "600" },
  ganhosValor: { fontSize: 36, fontWeight: "900", marginVertical: 4 },
  ganhosLinha: { flexDirection: "row", gap: 16, marginBottom: 12 },
  ganhosItemLabel: { fontSize: 11, color: "#6B7280" },
  ganhosItemVal: { fontSize: 16, fontWeight: "700", color: "#111" },
  ganhosGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  ganhosStat: { flex: 1, minWidth: "45%", backgroundColor: "#F3F4F6", borderRadius: 14, padding: 12, gap: 3 },
  ganhosStatVal: { fontSize: 16, fontWeight: "800", color: "#111" },
  ganhosStatLabel: { fontSize: 11, color: "#6B7280" },
  ganhosDiv: { fontSize: 12, color: "#6B7280", fontWeight: "700", marginTop: 12, textAlign: "center" },
  aviso: { flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: "#FFF", borderRadius: 16, borderWidth: 1.5, padding: 12, ...sombra },
  avisoLabel: { fontSize: 12, color: "#6B7280", fontWeight: "600" },
  avisoTxt: { fontSize: 14, color: "#111", fontWeight: "800" },
  destinoOff: { borderWidth: 1, borderColor: "#EF4444", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  destinoOffTxt: { color: "#EF4444", fontWeight: "800", fontSize: 13 },
  pdvBadge: { minWidth: 28, height: 28, borderRadius: 14, backgroundColor: "#10B981", alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
  pdvBadgeTxt: { color: "#FFF", fontSize: 14, fontWeight: "900" },
  chamadaTag: { flexDirection: "row", alignItems: "center", gap: 3, backgroundColor: "#FFF", borderRadius: 12, paddingHorizontal: 7, paddingVertical: 3, borderWidth: 1, borderColor: "#E5E7EB" },
  chamadaTagTxt: { fontSize: 12, fontWeight: "800", color: "#111" },
  lateral: { position: "absolute", right: 16, bottom: 210, gap: 12 },
  painel: { position: "absolute", left: 0, right: 0, bottom: 0, backgroundColor: "#FFF", borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 18, paddingTop: 10, paddingBottom: 16, gap: 12, ...sombra },
  alca: { alignSelf: "center", width: 44, height: 5, borderRadius: 3, backgroundColor: "#D1D5DB" },
  statusLinha: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  statusDot: { width: 10, height: 10, borderRadius: 5 },
  statusTxt: { fontSize: 18, fontWeight: "700", color: "#1F2937" },
  acoes: { flexDirection: "row", alignItems: "center", gap: 12 },
  acaoLado: { width: 52, height: 52, alignItems: "center", justifyContent: "center" },
  conectar: { flex: 1, backgroundColor: AMARELO, borderRadius: 32, paddingVertical: 18, alignItems: "center" },
  desconectar: { backgroundColor: "#1F2937" },
  conectarTxt: { fontSize: 22, fontWeight: "900", color: "#111" },
  carona: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 },
  caronaTxt: { fontSize: 13, fontWeight: "700", color: "#7C3AED" },
});
