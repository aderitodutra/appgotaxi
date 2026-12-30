import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from "react";
import { Alert, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import Constants from "expo-constants";
import { router } from "expo-router";

let Notifications: any = null;
if (Constants.appOwnership !== "expo" && Platform.OS !== "web") {
  try { Notifications = require("expo-notifications"); } catch {}
}

// Quantas vezes as abas do Pro estão montadas (0 = motorista está fora do Pro).
let proTabsMontadas = 0;
export function marcarProTabsMontadas(montada: boolean) {
  proTabsMontadas = Math.max(0, proTabsMontadas + (montada ? 1 : -1));
}

const STORAGE_KEY = "@gotaxi_pro_user";
const ONLINE_KEY = "@gotaxi_pro_online";
const ULTIMA_NOTIF_KEY = "@gotaxi_pro_ultima_notif";
const API_BASE = process.env.EXPO_PUBLIC_DOMAIN
  ? `https://${process.env.EXPO_PUBLIC_DOMAIN}/api`
  : "/api";

export type TipoPro = "motorista" | "entregador" | "delivery";

export interface ProUser {
  id: number;
  nome: string;
  telefone: string;
  cpf?: string;
  email?: string;
  foto?: string;
  status: string;
  tipo_profissional: TipoPro;
  cidade?: string;
  estado?: string;
  veiculo_marca?: string;
  veiculo_modelo?: string;
  veiculo_ano?: number;
  veiculo_cor?: string;
  veiculo_placa?: string;
  tipo_veiculo?: string;
  categorias_habilitadas?: { categoria_id: number; categoria_nome: string }[];
  doc_cnh_status: string;
  doc_veiculo_status: string;
  doc_selfie_status: string;
  percentual_repasse: number;
  status_repasse: string;
  saldo: number;
  total_ganhos: number;
  total_corridas: number;
  avaliacao_media: number;
  criado_em: string;
  token: string;
  pix_tipo?: string;
  pix_chave?: string;
  pix_imagem_url?: string;
  codigo_referral?: string | null;
  aceita_pagamento_direto?: boolean;
  aceita_pagamento_app?: boolean;
  aceita_dinheiro?: boolean;
  aceita_pix_direto?: boolean;
  aceita_cartao_direto?: boolean;
  genero?: "feminino" | "masculino" | null;
  aceita_passageiros?: "todos" | "somente_mulheres";
  aceita_entregas?: boolean;
}

interface ProAuthContextType {
  proUser: ProUser | null;
  isLoaded: boolean;
  isLoggedIn: boolean;
  online: boolean;
  setOnline: React.Dispatch<React.SetStateAction<boolean>>;
  login: (telefone: string, pin: string) => Promise<{ ok: boolean; error?: string }>;
  cadastro: (data: {
    nome: string; telefone: string; pin: string;
    cpf?: string; tipo_profissional: TipoPro; genero?: "feminino" | "masculino";
  }) => Promise<{ ok: boolean; error?: string }>;
  logout: () => Promise<void>;
  excluirConta: (pin: string) => Promise<{ ok: boolean; error?: string }>;
  refreshPerfil: () => Promise<void>;
  updateLocal: (data: Partial<ProUser>) => void;
}

const ProAuthContext = createContext<ProAuthContextType | null>(null);

const PING_INTERVAL_MS = 15_000; // send GPS every 15 seconds

// ── GPS com a tela apagada (Android) ─────────────────────────────────────────
// Enquanto o motorista está ONLINE, um serviço em primeiro plano com a
// notificação fixa "você está online" mantém o GPS e o sinal chegando à API,
// mesmo com a tela apagada ou em outro app.
let TaskManager: any = null;
if (Platform.OS === "android" && Constants.appOwnership !== "expo") {
  try { TaskManager = require("expo-task-manager"); } catch {}
}
const TAREFA_GPS_ONLINE = "gotaxi-pro-gps-online";
let ultimoGpsSegundoPlano = 0;

if (TaskManager && !TaskManager.isTaskDefined(TAREFA_GPS_ONLINE)) {
  TaskManager.defineTask(TAREFA_GPS_ONLINE, async ({ data, error }: any) => {
    if (error) return;
    const locs = data?.locations;
    const loc = Array.isArray(locs) ? locs[locs.length - 1] : null;
    if (!loc?.coords || Date.now() - ultimoGpsSegundoPlano < 10_000) return;
    ultimoGpsSegundoPlano = Date.now();
    try {
      const [[, raw], [, onlineRaw]] = await AsyncStorage.multiGet([STORAGE_KEY, ONLINE_KEY]);
      const token = raw ? JSON.parse(raw)?.token : null;
      if (onlineRaw !== "1" || !token) {
        await pararGpsSegundoPlano();
        return;
      }
      await fetch(`${API_BASE}/motorista-app/localizacao`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ lat: loc.coords.latitude, lng: loc.coords.longitude, online: true }),
      });
    } catch {}
  });
}

async function iniciarGpsSegundoPlano() {
  if (!TaskManager) return;
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (status !== "granted") return;
    if (await Location.hasStartedLocationUpdatesAsync(TAREFA_GPS_ONLINE)) return;
    await Location.startLocationUpdatesAsync(TAREFA_GPS_ONLINE, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: PING_INTERVAL_MS,
      distanceInterval: 0,
      foregroundService: {
        notificationTitle: "GoTaxi Pro: você está online",
        notificationBody: "Recebendo chamadas. Toque para abrir o app.",
        notificationColor: "#F59E0B",
        killServiceOnDestroy: false,
      },
    });
  } catch {}
}

async function pararGpsSegundoPlano() {
  if (!TaskManager) return;
  try {
    if (await Location.hasStartedLocationUpdatesAsync(TAREFA_GPS_ONLINE)) {
      await Location.stopLocationUpdatesAsync(TAREFA_GPS_ONLINE);
    }
  } catch {}
}

export function ProAuthProvider({ children }: { children: React.ReactNode }) {
  const [proUser, setProUser] = useState<ProUser | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [online, setOnline] = useState(false);
  const pingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const proUserRef = useRef<ProUser | null>(null);
  proUserRef.current = proUser;

  useEffect(() => {
    AsyncStorage.multiGet([STORAGE_KEY, ONLINE_KEY]).then(([[, raw], [, onlineRaw]]) => {
      if (raw) {
        try {
          const u = JSON.parse(raw);
          setProUser(u);
          // Se o Android fechou o app com o motorista ONLINE, ele volta ONLINE.
          if (onlineRaw === "1" && u?.status === "aprovado") setOnline(true);
        } catch {}
      }
      setIsLoaded(true);
    }).catch(() => setIsLoaded(true));
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    if (online) AsyncStorage.setItem(ONLINE_KEY, "1").catch(() => {});
    else AsyncStorage.removeItem(ONLINE_KEY).catch(() => {});
  }, [online, isLoaded]);

  // ── GPS tracking loop ─────────────────────────────────────────────────────
  // Strategy: ALWAYS keep ultimo_ping fresh by hitting /status-online first
  // (no GPS needed). Then try to update lat/lng via /localizacao. If GPS fails
  // we still appear online to the PDV — just with stale coordinates.
  const permissionWarnedRef = useRef(false);

  const pingOnline = useCallback(async () => {
    const user = proUserRef.current;
    if (!user?.token) return;
    try {
      const r = await fetch(`${API_BASE}/motorista-app/status-online`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.token}` },
        body: JSON.stringify({ online: true }),
      });
      if (r.status === 403) {
        const d = await r.json().catch(() => ({}));
        if (d?.error === "foto_obrigatoria") {
          setOnline(false);
          Alert.alert("Foto obrigatória", d.message || "Envie sua foto de perfil em Menu → Foto do perfil para ficar online.");
        }
      }
    } catch {}
  }, []);

  const pingOffline = useCallback(async () => {
    const user = proUserRef.current;
    if (!user?.token) return;
    try {
      await fetch(`${API_BASE}/motorista-app/status-online`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.token}` },
        body: JSON.stringify({ online: false }),
      });
    } catch {}
  }, []);

  const sendGpsLocation = useCallback(async () => {
    const user = proUserRef.current;
    if (!user?.token) return;
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== "granted") {
        if (!permissionWarnedRef.current && Platform.OS !== "web") {
          permissionWarnedRef.current = true;
          Alert.alert(
            "Permissão de localização necessária",
            "Para você aparecer no mapa do parceiro como boy disponível, precisamos da sua localização. Ative a permissão nas configurações do telefone.",
          );
        }
        return;
      }
      permissionWarnedRef.current = false;
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      const locRes = await fetch(`${API_BASE}/motorista-app/localizacao`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${user.token}` },
        body: JSON.stringify({ lat: loc.coords.latitude, lng: loc.coords.longitude, online: true }),
      });
      const locData = await locRes.json().catch(() => null);
      if (locData?.destino_chegou) {
        Alert.alert(
          "Você chegou ao destino",
          `O modo destino foi desligado${locData.destino_endereco ? ` (${locData.destino_endereco})` : ""}. Você volta a receber corridas para qualquer direção.`,
        );
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (pingRef.current) { clearInterval(pingRef.current); pingRef.current = null; }
    if (online) {
      // Mark online + push GPS immediately
      pingOnline();
      sendGpsLocation().finally(iniciarGpsSegundoPlano);
      // Keep both alive on a timer
      pingRef.current = setInterval(() => {
        pingOnline();
        sendGpsLocation();
        iniciarGpsSegundoPlano();
      }, PING_INTERVAL_MS);
    } else {
      pararGpsSegundoPlano();
      pingOffline();
    }
    return () => { if (pingRef.current) clearInterval(pingRef.current); };
  }, [online, pingOnline, pingOffline, sendGpsLocation]);

  // Fora do Pro (tela inicial ou Clientes), tocar no aviso de chamada abre o Pro.
  useEffect(() => {
    if (!online || !Notifications) return;
    const abrirPro = (resp: any) => {
      const d = resp?.notification?.request?.content?.data || {};
      const chamada = d.corrida_id || d.entrega_id || d.pedido_id
        || ["corrida", "nova_corrida", "entrega", "nova_entrega_pdv"].includes(String(d.type || ""));
      if (chamada && proTabsMontadas === 0) router.navigate("/pro/(tabs)" as any);
    };
    const sub = Notifications.addNotificationResponseReceivedListener((resp: any) => {
      const id = resp?.notification?.request?.identifier;
      if (id) AsyncStorage.setItem(ULTIMA_NOTIF_KEY, id).catch(() => {});
      abrirPro(resp);
    });
    // App aberto pelo toque no aviso depois de o Android ter fechado o app.
    Notifications.getLastNotificationResponseAsync?.().then(async (resp: any) => {
      const id = resp?.notification?.request?.identifier;
      const data = Number(resp?.notification?.date) || 0;
      const dataMs = data > 1e12 ? data : data * 1000;
      if (!id || Date.now() - dataMs > 2 * 60_000) return;
      if ((await AsyncStorage.getItem(ULTIMA_NOTIF_KEY).catch(() => null)) === id) return;
      AsyncStorage.setItem(ULTIMA_NOTIF_KEY, id).catch(() => {});
      setTimeout(() => abrirPro(resp), 500);
    }).catch(() => {});
    return () => { try { sub?.remove?.(); } catch {} };
  }, [online]);

  const save = async (u: ProUser | null) => {
    if (u) await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(u));
    else await AsyncStorage.removeItem(STORAGE_KEY);
    setProUser(u);
  };

  const login = useCallback(async (telefone: string, pin: string) => {
    try {
      const res = await fetch(`${API_BASE}/motorista-app/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ telefone: telefone.replace(/\D/g, ""), pin }),
      });
      const data = await res.json();
      if (!res.ok) return { ok: false, error: data.error || "Credenciais inválidas" };
      await save(data);
      return { ok: true };
    } catch {
      return { ok: false, error: "Sem conexão. Verifique sua internet." };
    }
  }, []);

  const cadastro = useCallback(async (form: {
    nome: string; telefone: string; pin: string;
    cpf?: string; tipo_profissional: TipoPro; genero?: "feminino" | "masculino";
  }) => {
    const url = `${API_BASE}/motorista-app/cadastro`;
    try {
      console.log("[cadastro] POST", url, { ...form, pin: "***" });
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, telefone: form.telefone.replace(/\D/g, "") }),
      });
      const data = await res.json().catch(() => ({}));
      console.log("[cadastro] response", res.status, data);
      if (!res.ok) return { ok: false, error: data.error || `Erro ${res.status} ao cadastrar` };
      if (!data?.id || !data?.token) {
        return { ok: false, error: "Resposta inválida do servidor (sem id/token)." };
      }
      await save(data);
      return { ok: true };
    } catch (err: any) {
      console.log("[cadastro] erro fetch:", err?.message || err);
      return { ok: false, error: `Sem conexão (${err?.message || "fetch falhou"}). Verifique sua internet.` };
    }
  }, []);

  const logout = useCallback(async () => {
    // Logout: limpa AsyncStorage AGORA mas defere o setProUser(null) para
    // depois da navegação. Caso contrário, telas ainda montadas (perfil,
    // pendente, tabs) re-renderizam com proUser=null antes de desmontar e
    // estouram no ErrorBoundary ("Something went wrong").
    // 800ms cobre transição de Stack.replace + animação padrão do expo-router
    // em devices mais lentos.
    try { await AsyncStorage.multiRemove([STORAGE_KEY, ONLINE_KEY]); } catch {}
    setOnline(false);
    setTimeout(() => setProUser(null), 800);
  }, []);

  const excluirConta = useCallback(async (pin: string) => {
    if (!proUser?.token) return { ok: false, error: "Não autenticado" };
    try {
      const res = await fetch(`${API_BASE}/motorista-app/excluir-conta`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${proUser.token}` },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data.message || data.error || "Não foi possível excluir a conta" };
      return { ok: true };
    } catch {
      return { ok: false, error: "Sem conexão com o servidor" };
    }
  }, [proUser]);

  const refreshPerfil = useCallback(async () => {
    if (!proUser?.token) return;
    try {
      const res = await fetch(`${API_BASE}/motorista-app/perfil`, {
        headers: { Authorization: `Bearer ${proUser.token}` },
      });
      if (res.ok) {
        const data = await res.json();
        await save({ ...data, token: proUser.token });
      }
    } catch {}
  }, [proUser]);

  const updateLocal = useCallback((data: Partial<ProUser>) => {
    if (!proUser) return;
    const updated = { ...proUser, ...data };
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    setProUser(updated);
  }, [proUser]);

  return (
    <ProAuthContext.Provider value={{
      proUser, isLoaded, isLoggedIn: !!proUser,
      online, setOnline,
      login, cadastro, logout, excluirConta, refreshPerfil, updateLocal,
    }}>
      {children}
    </ProAuthContext.Provider>
  );
}

export function useProAuth() {
  const ctx = useContext(ProAuthContext);
  if (!ctx) throw new Error("useProAuth must be inside ProAuthProvider");
  return ctx;
}

export const PRO_COLORS: Record<TipoPro, string> = {
  motorista: "#3B82F6",
  entregador: "#10B981",
  delivery:   "#F97316",
};

export const PRO_LABELS: Record<TipoPro, string> = {
  motorista: "Motorista de App",
  entregador: "Entregador",
  delivery:   "Delivery de Comida",
};

export const PRO_ICONS: Record<TipoPro, string> = {
  motorista: "🚗",
  entregador: "📦",
  delivery:   "🍔",
};

export const PRO_JOB: Record<TipoPro, string> = {
  motorista: "Corridas",
  entregador: "Entregas",
  delivery:   "Pedidos",
};
