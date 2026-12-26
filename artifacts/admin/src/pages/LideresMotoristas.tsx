import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "@/lib/auth";

const API = "/api";

interface Motorista {
  id: number;
  nome: string;
  telefone: string;
  status: string;
  cidade?: string | null;
  estado?: string | null;
  lider_cidade?: boolean;
}

interface Cidade {
  chave: string;
  nome: string;
  motoristas: Motorista[];
  lider: Motorista | null;
}

type Filtro = "todas" | "com" | "sem";

const chaveCidade = (m: Motorista) => `${(m.cidade || "").trim().toLowerCase()}|${(m.estado || "").trim().toUpperCase()}`;
const nomeCidade = (m: Motorista) => `${(m.cidade || "").trim()}${m.estado ? `/${m.estado.trim().toUpperCase()}` : ""}`;

export default function LideresMotoristas() {
  const { token } = useAuth();
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const [motoristas, setMotoristas] = useState<Motorista[]>([]);
  const [loading, setLoading] = useState(true);
  const [salvando, setSalvando] = useState<string | null>(null);
  const [busca, setBusca] = useState("");
  const [filtro, setFiltro] = useState<Filtro>("todas");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API}/motorista-app/admin/list`, { headers });
      if (res.ok) setMotoristas(await res.json());
    } catch (_) {}
    setLoading(false);
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const cidades = useMemo(() => Object.values(motoristas.reduce((acc, m) => {
    if (!(m.cidade || "").trim()) return acc;
    const k = chaveCidade(m);
    acc[k] ??= { chave: k, nome: nomeCidade(m), motoristas: [], lider: null };
    acc[k].motoristas.push(m);
    if (m.lider_cidade) acc[k].lider = m;
    return acc;
  }, {} as Record<string, Cidade>))
    .map(c => ({ ...c, motoristas: c.motoristas.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")) }))
    .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR")), [motoristas]);

  const semCidade = motoristas.filter(m => !(m.cidade || "").trim()).length;
  const comLider = cidades.filter(c => c.lider).length;
  const visiveis = cidades
    .filter(c => filtro === "todas" || (filtro === "com" ? !!c.lider : !c.lider))
    .filter(c => !busca.trim() || c.nome.toLowerCase().includes(busca.trim().toLowerCase())
      || (c.lider?.nome || "").toLowerCase().includes(busca.trim().toLowerCase()));

  const alterar = async (c: Cidade, id: number, lider: boolean) => {
    const m = c.motoristas.find(x => x.id === id);
    if (!m) return;
    const msg = !lider
      ? `Tirar ${m.nome} da liderança de ${c.nome}?`
      : c.lider
        ? `${c.lider.nome} é o líder de ${c.nome}.\n\nTrocar o líder para ${m.nome}?`
        : `Tornar ${m.nome} o líder de ${c.nome}?`;
    if (!window.confirm(msg)) return;
    setSalvando(c.chave);
    try {
      const res = await fetch(`${API}/motorista-app/admin/${id}/lider`, {
        method: "PATCH", headers, body: JSON.stringify({ lider }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        window.alert(d.error || "Não foi possível alterar o líder");
      }
      await load();
    } catch (_) {}
    setSalvando(null);
  };

  const FILTROS: { k: Filtro; label: string; n: number }[] = [
    { k: "todas", label: "Todas", n: cidades.length },
    { k: "com", label: "Com líder", n: comLider },
    { k: "sem", label: "Sem líder", n: cidades.length - comLider },
  ];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-foreground">★ Líderes por cidade</h1>
        <p className="text-sm text-muted-foreground mt-0.5">
          Um líder por cidade. Escolher outro tira o selo do anterior.
          {semCidade > 0 ? ` ${semCidade} motorista${semCidade !== 1 ? "s" : ""} sem cidade no cadastro não aparece${semCidade !== 1 ? "m" : ""} aqui.` : ""}
        </p>
      </div>

      <div className="flex flex-wrap gap-2 items-center">
        {FILTROS.map(f => (
          <button key={f.k} onClick={() => setFiltro(f.k)}
            className={`px-3 py-1.5 text-xs rounded-lg font-semibold border transition-colors ${filtro === f.k ? "bg-amber-400 text-black border-amber-400" : "bg-card text-foreground border-border hover:bg-muted"}`}>
            {f.label} ({f.n})
          </button>
        ))}
        <input
          type="text"
          placeholder="Buscar cidade ou líder..."
          value={busca}
          onChange={e => setBusca(e.target.value)}
          className="border border-border rounded-lg px-3 py-1.5 text-sm bg-background text-foreground min-w-[220px] ml-auto"
        />
      </div>

      {loading ? (
        <div className="flex justify-center py-16">
          <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
        </div>
      ) : visiveis.length === 0 ? (
        <p className="text-sm text-muted-foreground py-12 text-center">Nenhuma cidade encontrada</p>
      ) : (
        <div className="bg-card border border-border rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-muted-foreground text-xs uppercase">
              <tr>
                <th className="text-left px-4 py-2.5">Cidade</th>
                <th className="text-left px-4 py-2.5">Líder</th>
                <th className="text-center px-4 py-2.5">Motoristas</th>
                <th className="text-left px-4 py-2.5">Escolher líder</th>
              </tr>
            </thead>
            <tbody>
              {visiveis.map(c => (
                <tr key={c.chave} className="border-t border-border">
                  <td className="px-4 py-3 font-semibold text-foreground whitespace-nowrap">📍 {c.nome}</td>
                  <td className="px-4 py-3">
                    {c.lider ? (
                      <div>
                        <p className="font-semibold text-amber-500">★ {c.lider.nome}</p>
                        <p className="text-xs text-muted-foreground">{c.lider.telefone}</p>
                      </div>
                    ) : <span className="text-muted-foreground italic">sem líder</span>}
                  </td>
                  <td className="px-4 py-3 text-center text-muted-foreground">{c.motoristas.length}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <select
                        value={c.lider?.id ?? ""}
                        disabled={salvando === c.chave}
                        onChange={e => { const id = Number(e.target.value); if (id) alterar(c, id, true); }}
                        className="text-sm border border-border rounded-lg px-2 py-1.5 bg-background text-foreground max-w-[260px]"
                      >
                        <option value="" disabled>Selecione o motorista</option>
                        {c.motoristas.map(m => (
                          <option key={m.id} value={m.id}>
                            {m.nome}{m.status !== "aprovado" ? ` (${m.status.replace("_", " ")})` : ""}
                          </option>
                        ))}
                      </select>
                      {c.lider && (
                        <button onClick={() => alterar(c, c.lider!.id, false)} disabled={salvando === c.chave}
                          className="px-2.5 py-1.5 text-xs rounded-lg font-medium bg-red-50 text-red-600 border border-red-200 hover:bg-red-100 disabled:opacity-40">
                          Remover
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
