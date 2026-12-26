import React, { useEffect, useRef, useState } from "react";
import { useAuth, API, authHeaders } from "@/lib/auth";

type Cidade = { chave: string; uf: string; cidade: string; total: number; on: number; off: number; com_gps: number };
type Profissional = {
  id: number; nome: string; telefone?: string; status: string; ativo: boolean;
  lat: number | null; lng: number | null; min_sem_sinal: number | null;
  veiculo_modelo?: string; veiculo_placa?: string; veiculo_cor?: string;
  cidade?: string; estado?: string; on: boolean; lider?: boolean;
};
type Filtro = "todos" | "on" | "off";

const ATUALIZAR_MS = 10000;
const COR_ON = "#10B981";
const COR_OFF = "#94A3B8";
const TODAS = "__todas__";

const nomeCidade = (c: Cidade) => c.chave ? `${c.cidade}${c.uf ? ` - ${c.uf}` : ""}` : "Sem cidade";
const idCidade = (c: Cidade) => `${c.chave}|${c.uf}`;

function ultimoSinal(min: number | null) {
  if (min == null) return "sem sinal";
  if (min < 1) return "agora";
  if (min < 60) return `há ${min} min`;
  if (min < 1440) return `há ${Math.round(min / 60)} h`;
  return `há ${Math.round(min / 1440)} dias`;
}

function iconeCarro(cor: string, lider = false) {
  const estrela = lider
    ? `<circle cx="29" cy="7" r="6.5" fill="#F59E0B" stroke="#ffffff" stroke-width="1.5"/>
    <path fill="#ffffff" d="M29 2.8l1.2 2.5 2.7.4-2 1.9.5 2.7-2.4-1.3-2.4 1.3.5-2.7-2-1.9 2.7-.4z"/>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">
    <circle cx="18" cy="18" r="16" fill="${cor}" stroke="${lider ? "#F59E0B" : "#ffffff"}" stroke-width="${lider ? 3 : 2.5}"/>
    <path fill="#ffffff" d="M11.5 15.2l1.6-4.1c.3-.8 1-1.3 1.9-1.3h6c.9 0 1.6.5 1.9 1.3l1.6 4.1c.9.3 1.5 1.1 1.5 2.1v5.2c0 .6-.4 1-1 1h-1.2c-.6 0-1-.4-1-1v-1H13.2v1c0 .6-.4 1-1 1H11c-.6 0-1-.4-1-1v-5.2c0-1 .6-1.8 1.5-2.1zm2.3-.2h8.4l-1.2-3.1c-.1-.2-.3-.3-.5-.3h-5c-.2 0-.4.1-.5.3L13.8 15zm-.5 4.6a1.3 1.3 0 1 0 0-2.6 1.3 1.3 0 0 0 0 2.6zm9.4 0a1.3 1.3 0 1 0 0-2.6 1.3 1.3 0 0 0 0 2.6z"/>
    ${estrela}
  </svg>`;
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function escapar(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function Contador({ label, valor, cor }: { label: string; valor: number; cor: string }) {
  return (
    <div className="bg-card border border-border rounded-xl px-4 py-2 flex items-baseline gap-2">
      <p className="text-xl font-bold" style={{ color: cor }}>{valor}</p>
      <p className="text-sm font-medium text-foreground/70">{label}</p>
    </div>
  );
}

export default function Tracking() {
  const { token } = useAuth();
  const mapRef = useRef<HTMLDivElement>(null);
  const mapa = useRef<any>(null);
  const info = useRef<any>(null);
  const marcadores = useRef<Map<number, any>>(new Map());
  const enquadrar = useRef(true);
  const [mapaPronto, setMapaPronto] = useState(false);
  const [erroMapa, setErroMapa] = useState("");
  const [cidades, setCidades] = useState<Cidade[]>([]);
  const [selecionada, setSelecionada] = useState<string>(TODAS);
  const [lista, setLista] = useState<Profissional[]>([]);
  const [filtro, setFiltro] = useState<Filtro>("todos");
  const [atualizadoEm, setAtualizadoEm] = useState<Date | null>(null);

  useEffect(() => {
    const w = window as any;
    const iniciar = () => {
      if (!mapRef.current) return;
      mapa.current = new w.google.maps.Map(mapRef.current, {
        center: { lat: -15.7801, lng: -47.9292 }, zoom: 4,
        mapTypeControl: false, streetViewControl: false, fullscreenControl: true,
      });
      info.current = new w.google.maps.InfoWindow();
      setMapaPronto(true);
    };
    if (w.google?.maps) { iniciar(); return; }
    fetch(`${API}/tracking/maps-key`, { headers: authHeaders(token) })
      .then(r => r.json())
      .then(({ key }) => {
        if (!key) { setErroMapa("Chave do Google Maps não configurada na API."); return; }
        const s = document.createElement("script");
        s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}`;
        s.async = true;
        s.onload = iniciar;
        s.onerror = () => setErroMapa("Não foi possível carregar o Google Maps.");
        document.head.appendChild(s);
      })
      .catch(() => setErroMapa("Não foi possível carregar o Google Maps."));
  }, [token]);

  useEffect(() => {
    let ativo = true;
    const carregar = () => fetch(`${API}/tracking/cidades?segmento=motoristas`, { headers: authHeaders(token) })
      .then(r => r.ok ? r.json() : [])
      .then((d: Cidade[]) => {
        if (!ativo || !Array.isArray(d)) return;
        setCidades(d);
        setSelecionada(atual => atual && atual !== TODAS && d.some(c => idCidade(c) === atual) ? atual : TODAS);
      })
      .catch(() => {});
    carregar();
    const t = setInterval(carregar, ATUALIZAR_MS);
    return () => { ativo = false; clearInterval(t); };
  }, [token]);

  useEffect(() => {
    if (!selecionada) return;
    let ativo = true;
    enquadrar.current = true;
    setLista([]);
    const [chave, uf] = selecionada.split("|");
    const qs = selecionada === TODAS ? "" : `&cidade=${encodeURIComponent(chave)}&uf=${encodeURIComponent(uf ?? "")}`;
    const carregar = () => fetch(`${API}/tracking/motoristas?segmento=motoristas${qs}`, { headers: authHeaders(token) })
      .then(r => r.ok ? r.json() : [])
      .then((d: Profissional[]) => {
        if (!ativo || !Array.isArray(d)) return;
        setLista(d);
        setAtualizadoEm(new Date());
      })
      .catch(() => {});
    carregar();
    const t = setInterval(carregar, ATUALIZAR_MS);
    return () => { ativo = false; clearInterval(t); };
  }, [selecionada, token]);

  const visiveis = lista.filter(m => filtro === "todos" || (filtro === "on" ? m.on : !m.on));

  useEffect(() => {
    const gm = (window as any).google?.maps;
    if (!mapaPronto || !gm) return;
    const atuais = marcadores.current;
    const ids = new Set<number>();
    const limites = new gm.LatLngBounds();
    for (const m of visiveis) {
      if (m.lat == null || m.lng == null) continue;
      ids.add(m.id);
      const pos = { lat: m.lat, lng: m.lng };
      limites.extend(pos);
      const icone = {
        url: iconeCarro(m.on ? COR_ON : COR_OFF, m.lider),
        scaledSize: new gm.Size(36, 36),
        anchor: new gm.Point(18, 18),
      };
      const html = `<div style="color:#111;font-size:13px;line-height:1.4">
        <b>${escapar(m.nome)}</b>${m.lider ? ` <span style="color:#D97706;font-weight:700">★ Líder${m.cidade ? ` de ${escapar(m.cidade)}` : ""}</span>` : ""}<br/>
        <span style="color:${m.on ? COR_ON : "#64748B"};font-weight:600">${m.on ? "ON" : "OFF"}</span> · ${escapar(ultimoSinal(m.min_sem_sinal))}<br/>
        ${escapar(m.telefone)}${m.veiculo_modelo ? `<br/>${escapar(m.veiculo_modelo)} ${escapar(m.veiculo_cor)} ${escapar(m.veiculo_placa)}` : ""}
      </div>`;
      let mk = atuais.get(m.id);
      if (!mk) {
        mk = new gm.Marker({ map: mapa.current, position: pos, title: m.nome, icon: icone, zIndex: m.lider ? 3 : m.on ? 2 : 1 });
        mk.addListener("click", () => { info.current.setContent(mk.__html); info.current.open(mapa.current, mk); });
        atuais.set(m.id, mk);
      } else {
        mk.setPosition(pos);
        mk.setIcon(icone);
        mk.setZIndex(m.lider ? 3 : m.on ? 2 : 1);
      }
      mk.__html = html;
    }
    for (const [id, mk] of atuais) {
      if (!ids.has(id)) { mk.setMap(null); atuais.delete(id); }
    }
    if (enquadrar.current && ids.size > 0) {
      enquadrar.current = false;
      if (ids.size === 1) { mapa.current.setCenter(limites.getCenter()); mapa.current.setZoom(14); }
      else mapa.current.fitBounds(limites, 60);
    }
  }, [visiveis, mapaPronto]);

  const totalOn = lista.filter(m => m.on).length;
  const semGps = lista.filter(m => m.lat == null || m.lng == null).length;

  return (
    <div className="p-6 space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Tracking</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Motoristas ON e OFF por cidade, em tempo real{atualizadoEm ? ` · atualizado ${atualizadoEm.toLocaleTimeString("pt-BR")}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select value={selecionada} onChange={e => setSelecionada(e.target.value)}
            className="h-9 px-3 rounded-lg bg-card border border-border text-sm text-foreground">
            <option value={TODAS}>Todas as cidades</option>
            {cidades.map(c => (
              <option key={idCidade(c)} value={idCidade(c)}>{nomeCidade(c)} ({c.on} ON / {c.off} OFF)</option>
            ))}
          </select>
          <div className="flex rounded-lg border border-border overflow-hidden">
            {([["todos", "Todos"], ["on", "ON"], ["off", "OFF"]] as [Filtro, string][]).map(([v, l]) => (
              <button key={v} onClick={() => setFiltro(v)}
                className={`px-3 h-9 text-sm font-medium ${filtro === v ? "bg-primary text-primary-foreground" : "bg-card text-foreground/70 hover:bg-secondary"}`}>
                {l}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Contador label="ON" valor={totalOn} cor={COR_ON} />
        <Contador label="OFF" valor={lista.length - totalOn} cor={COR_OFF} />
        <Contador label="Total" valor={lista.length} cor="currentColor" />
        <Contador label="Sem localização" valor={semGps} cor="#F59E0B" />
      </div>

      <div className="bg-card border border-border rounded-xl overflow-hidden">
        {erroMapa
          ? <div className="h-[calc(100vh-220px)] min-h-[520px] flex items-center justify-center text-sm text-muted-foreground">{erroMapa}</div>
          : <div ref={mapRef} className="h-[calc(100vh-220px)] min-h-[520px] w-full" />}
      </div>
    </div>
  );
}
