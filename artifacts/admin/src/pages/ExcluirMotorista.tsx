import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "@/lib/auth";

const API = "/api";

interface Motorista {
  id: number;
  nome: string;
  telefone: string;
  email?: string | null;
  status: string;
  veiculo_placa?: string | null;
  cidade?: string | null;
  estado?: string | null;
  total_corridas: number;
}

const normalizar = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

export default function ExcluirMotorista() {
  const { token } = useAuth();
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const [motoristas, setMotoristas] = useState<Motorista[]>([]);
  const [loading, setLoading] = useState(true);
  const [busca, setBusca] = useState("");
  const [selecionado, setSelecionado] = useState<Motorista | null>(null);
  const [confirmacao, setConfirmacao] = useState("");
  const [excluindo, setExcluindo] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API}/motorista-app/admin/list`, { headers });
      if (res.ok) setMotoristas(await res.json());
    } catch (_) {}
    setLoading(false);
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const resultados = useMemo(() => {
    const q = busca.trim().toLowerCase();
    if (q.length < 2) return [];
    return motoristas.filter(m =>
      m.nome.toLowerCase().includes(q) ||
      (m.telefone || "").includes(q) ||
      (m.email || "").toLowerCase().includes(q) ||
      (m.veiculo_placa || "").toLowerCase().includes(q)
    ).slice(0, 20);
  }, [busca, motoristas]);

  const escolher = (m: Motorista) => { setSelecionado(m); setConfirmacao(""); };
  const cancelar = () => { setSelecionado(null); setConfirmacao(""); };
  const nomeConfere = !!selecionado && normalizar(confirmacao) === normalizar(selecionado.nome);

  const excluir = async () => {
    if (!selecionado || !nomeConfere) return;
    setExcluindo(true);
    try {
      const res = await fetch(`${API}/motorista-app/admin/${selecionado.id}`, { method: "DELETE", headers });
      if (res.ok) {
        window.alert(`${selecionado.nome} foi excluído.`);
        setMotoristas(prev => prev.filter(x => x.id !== selecionado.id));
        cancelar();
        setBusca("");
      } else {
        const err = await res.json().catch(() => ({}));
        window.alert(`Não foi possível excluir: ${err.error || res.statusText}`);
      }
    } catch (_) {
      window.alert("Falha de conexão ao excluir.");
    }
    setExcluindo(false);
  };

  return (
    <div className="space-y-5 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Excluir motorista</h1>
        <p className="text-sm text-muted-foreground mt-0.5">
          Busque o motorista e confirme digitando o nome completo. A exclusão não pode ser desfeita.
        </p>
      </div>

      {!selecionado && (
        <div className="space-y-3">
          <input
            type="text"
            autoFocus
            placeholder="Buscar por nome, telefone, e-mail ou placa..."
            value={busca}
            onChange={e => setBusca(e.target.value)}
            className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-background text-foreground"
          />
          {loading ? (
            <div className="flex justify-center py-10">
              <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
            </div>
          ) : busca.trim().length < 2 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">Digite pelo menos 2 letras para buscar</p>
          ) : resultados.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">Nenhum motorista encontrado</p>
          ) : (
            <div className="bg-card border border-border rounded-xl divide-y divide-border overflow-hidden">
              {resultados.map(m => (
                <div key={m.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-foreground truncate">{m.nome}</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {m.telefone}{m.veiculo_placa ? ` · ${m.veiculo_placa}` : ""}
                      {(m.cidade || "").trim() ? ` · ${m.cidade}${m.estado ? `/${m.estado}` : ""}` : ""}
                      {` · ${m.status.replace("_", " ")} · ${m.total_corridas} corrida${m.total_corridas !== 1 ? "s" : ""}`}
                    </p>
                  </div>
                  <button onClick={() => escolher(m)}
                    className="px-3 py-1.5 text-xs rounded-lg font-semibold bg-red-600/10 text-red-600 hover:bg-red-600/20 transition-colors border border-red-200 shrink-0">
                    🗑️ Excluir
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {selecionado && (
        <div className="bg-card border border-red-300 rounded-xl p-5 space-y-4">
          <div>
            <p className="font-bold text-foreground">{selecionado.nome}</p>
            <p className="text-sm text-muted-foreground">
              {selecionado.telefone}{selecionado.email ? ` · ${selecionado.email}` : ""}
            </p>
          </div>
          <div className="text-sm rounded-lg px-3 py-2 bg-red-600/10 text-red-600">
            {selecionado.total_corridas > 0
              ? `⚠️ Este motorista tem ${selecionado.total_corridas} corrida(s) registrada(s). Ao excluir, o histórico dele será perdido permanentemente.`
              : "⚠️ Essa ação não pode ser desfeita."}
          </div>
          <div className="space-y-1.5">
            <label className="text-sm text-foreground">
              Para confirmar, digite o nome completo: <b>{selecionado.nome}</b>
            </label>
            <input
              type="text"
              autoFocus
              value={confirmacao}
              onChange={e => setConfirmacao(e.target.value)}
              onPaste={e => e.preventDefault()}
              className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-background text-foreground"
            />
          </div>
          <div className="flex gap-2 justify-end">
            <button onClick={cancelar} disabled={excluindo}
              className="px-4 py-2 text-sm rounded-lg font-medium border border-border text-foreground hover:bg-muted disabled:opacity-50">
              Cancelar
            </button>
            <button onClick={excluir} disabled={!nomeConfere || excluindo}
              className="px-4 py-2 text-sm rounded-lg font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
              {excluindo ? "Excluindo..." : "Excluir definitivamente"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
