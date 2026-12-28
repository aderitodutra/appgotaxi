import React, { useState } from "react";
import { useAuth, authHeaders } from "@/lib/auth";

const BASE = "/api/admin/indicacao";

// Mostra quem indicou e, se ninguém indicou, permite vincular a um afiliado (líder da região).
export default function MigrarIndicacao({ tipo, id, nome, indicadoPor, onMigrado }: {
  tipo: "profissional" | "empresa";
  id: number;
  nome: string;
  indicadoPor?: string | null;
  onMigrado: (codigo: string) => void;
}) {
  const { token } = useAuth();
  const [busca, setBusca] = useState("");
  const [salvando, setSalvando] = useState(false);

  const migrar = async () => {
    const q = busca.trim();
    if (!q) { alert("Informe o ID ou o código do afiliado."); return; }
    setSalvando(true);
    try {
      const r = await fetch(`${BASE}/afiliado?busca=${encodeURIComponent(q)}`, { headers: authHeaders(token) });
      const afi = await r.json().catch(() => ({}));
      if (!r.ok) { alert(afi.error || "Afiliado não encontrado."); return; }
      if (!window.confirm(`Vincular ${nome} ao afiliado ${afi.nome || ""} (${afi.codigo})?\nDepois de migrar, não é possível trocar por aqui.`)) return;
      const res = await fetch(`${BASE}/${tipo}/${id}`, {
        method: "PATCH", headers: authHeaders(token),
        body: JSON.stringify({ afiliado: q }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { alert(data.error || "Não foi possível migrar."); return; }
      setBusca("");
      onMigrado(data.indicado_por);
    } catch (_) {
      alert("Falha de conexão.");
    } finally {
      setSalvando(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="px-2.5 py-1 rounded-md border border-border bg-background text-foreground/80" title="Código de quem indicou">
        {indicadoPor ? `Indicado por ${indicadoPor}` : "Ref: sem indicação"}
      </span>
      {!indicadoPor && (
        <>
          <span className="text-muted-foreground">Migrar para</span>
          <input
            value={busca}
            onChange={e => setBusca(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") migrar(); }}
            placeholder="ID ou código do afiliado"
            className="w-40 px-2.5 py-1 rounded-md border border-border bg-background text-foreground"
          />
          <button onClick={migrar} disabled={salvando}
            className="px-3 py-1 rounded-md font-medium bg-primary/10 text-primary hover:bg-primary/20 border border-primary/20 disabled:opacity-50">
            Migrar
          </button>
        </>
      )}
    </div>
  );
}
