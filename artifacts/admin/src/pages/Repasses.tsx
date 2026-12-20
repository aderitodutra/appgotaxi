import React, { useEffect, useState } from "react";
import { useAuth, API, authHeaders } from "@/lib/auth";

type RepassePDV = {
  id: number; empresa_id: number; empresa_nome: string;
  semana_inicio: string; semana_fim: string;
  receita_total: string; taxa_percentual: string;
  valor_repasse: string; status: string;
  pago_em?: string; criado_em: string;
  comprovante_path?: string; comprovante_enviado_em?: string; comprovante_observacao?: string;
  modulos_ativos?: string[] | null;
};

type RepassePro = {
  id: number; profissional_id: number; profissional_nome: string;
  telefone: string; tipo_profissional: string;
  semana_inicio: string; semana_fim: string;
  total_ganhos: number; percentual: number; valor_repasse: number;
  status: string; comprovante?: string; pago_em?: string;
};

const STATUS_CFG: Record<string, { label: string; color: string; dot: string }> = {
  pendente:   { label: "Pendente",   color: "bg-yellow-500/15 text-yellow-400 border border-yellow-500/20", dot: "bg-yellow-400" },
  aguardando: { label: "Aguardando", color: "bg-blue-500/15 text-blue-400 border border-blue-500/20",    dot: "bg-blue-400" },
  pago:       { label: "Pago",       color: "bg-green-500/15 text-green-400 border border-green-500/20",   dot: "bg-green-400" },
  bloqueado:  { label: "Bloqueado",  color: "bg-red-500/15 text-red-400 border border-red-500/20",         dot: "bg-red-400" },
};

const TIPO_LABELS: Record<string, string> = {
  motorista:  "🚗 Motoristas (Viagens)",
  delivery:   "🍔 Delivery",
  entregador: "📦 Entregadores",
  parceiro:   "🏪 Parceiro",
};

const MODULOS_REPASSE: { id: string; label: string; pro?: string; empresa?: string[] }[] = [
  { id: "motorista", label: "🚗 Corridas", pro: "motorista" },
  { id: "entrega", label: "📦 Entregas", pro: "entregador" },
  { id: "delivery", label: "🛵 Boy Delivery", pro: "delivery" },
  { id: "food", label: "🍔 Alimentação" },
  { id: "ecommerce", label: "🛍️ E-commerce" },
  { id: "servicos", label: "🔧 Serviços" },
  { id: "tur", label: "🚌 Tur Viagens", empresa: ["passagens", "tur"] },
  { id: "empresas", label: "🏪 Todas as empresas" },
];

function AbasModulos({ abas, atual, onChange }: { abas: { id: string; label: string }[]; atual: string; onChange: (id: string) => void }) {
  return (
    <div className="flex gap-1 bg-secondary/50 p-1 rounded-xl w-fit flex-wrap">
      {abas.map(a => (
        <button key={a.id} onClick={() => onChange(a.id)}
          className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all ${atual === a.id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>
          {a.label}
        </button>
      ))}
    </div>
  );
}

function fmtDate(d: string) { return new Date(d).toLocaleDateString("pt-BR"); }
function fmtBRL(v: number | string) { return `R$ ${Number(v || 0).toFixed(2).replace(".", ",")}` }

function ComprovanteModal({ url, nome, onClose }: { url: string; nome: string; onClose: () => void }) {
  const isPdf = url.endsWith(".pdf");
  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-card border border-border rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <h2 className="font-bold text-foreground">Comprovante — {nome}</h2>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors">
            <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div className="flex-1 overflow-auto p-4 flex items-center justify-center bg-black/20">
          {isPdf ? (
            <div className="text-center space-y-3">
              <svg className="w-16 h-16 text-muted-foreground mx-auto" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
              <a href={url} target="_blank" rel="noopener noreferrer" className="inline-block px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-semibold">Abrir PDF</a>
            </div>
          ) : (
            <img src={url} alt="Comprovante" className="max-w-full max-h-[50vh] object-contain rounded-lg shadow-lg" />
          )}
        </div>
        <div className="px-5 py-4 border-t border-border flex justify-end">
          <button onClick={onClose} className="px-4 py-2 bg-secondary border border-border rounded-lg text-sm font-medium text-foreground hover:bg-accent transition-colors">Fechar</button>
        </div>
      </div>
    </div>
  );
}

function TabelaPDV({ token, modulos }: { token: string | null; modulos?: string[] }) {
  const [todosRepasses, setRepasses] = useState<RepassePDV[]>([]);
  const repasses = modulos ? todosRepasses.filter(r => Array.isArray(r.modulos_ativos) && r.modulos_ativos.some(m => modulos.includes(m))) : todosRepasses;
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState("todos");
  const [atualizando, setAtualizando] = useState<number | null>(null);
  const [viewingComprovante, setViewingComprovante] = useState<RepassePDV | null>(null);

  const fetch_ = async () => {
    setLoading(true);
    const r = await fetch(`${API}/repasses`, { headers: authHeaders(token) });
    const d = await r.json();
    setRepasses(Array.isArray(d) ? d : []);
    setLoading(false);
  };
  useEffect(() => { fetch_(); }, [token]);

  const handlePagar = async (rep: RepassePDV) => {
    if (!confirm(`Confirmar pagamento de ${fmtBRL(rep.valor_repasse)} para ${rep.empresa_nome}?`)) return;
    setAtualizando(rep.id);
    await fetch(`${API}/repasses/${rep.id}/pagar`, { method: "PATCH", headers: authHeaders(token) });
    await fetch_();
    setAtualizando(null);
  };
  const handleBloquear = async (rep: RepassePDV) => {
    if (!confirm(`Bloquear acesso de ${rep.empresa_nome}?`)) return;
    setAtualizando(rep.id);
    await fetch(`${API}/repasses/${rep.id}/bloquear`, { method: "PATCH", headers: authHeaders(token) });
    await fetch_();
    setAtualizando(null);
  };

  const filtered = repasses.filter(r => filterStatus === "todos" || r.status === filterStatus);
  const totalPendente = repasses.filter(r => r.status === "pendente").reduce((s, r) => s + Number(r.valor_repasse), 0);
  const totalPago = repasses.filter(r => r.status === "pago").reduce((s, r) => s + Number(r.valor_repasse), 0);
  const totalBloqueado = repasses.filter(r => r.status === "bloqueado").length;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-4">
        <div className="bg-card border border-yellow-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-yellow-400">{fmtBRL(totalPendente)}</p>
          <p className="text-xs text-muted-foreground mt-1">{repasses.filter(r => r.status === "pendente").length} pendentes</p>
        </div>
        <div className="bg-card border border-green-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-green-400">{fmtBRL(totalPago)}</p>
          <p className="text-xs text-muted-foreground mt-1">{repasses.filter(r => r.status === "pago").length} pagos</p>
        </div>
        <div className="bg-card border border-red-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-red-400">{totalBloqueado}</p>
          <p className="text-xs text-muted-foreground mt-1">empresas bloqueadas</p>
        </div>
      </div>

      <div className="flex gap-2">
        {["todos", "pendente", "pago", "bloqueado"].map(s => (
          <button key={s} onClick={() => setFilterStatus(s)}
            className={`px-3 py-2 rounded-lg text-xs font-semibold transition-colors capitalize ${filterStatus === s ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground hover:text-foreground"}`}>
            {s === "todos" ? "Todos" : STATUS_CFG[s]?.label}
            {s !== "todos" && ` (${repasses.filter(r => r.status === s).length})`}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-48 text-muted-foreground gap-3">
          <div className="w-5 h-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          Calculando repasses...
        </div>
      ) : (
        <div className="bg-card border border-border rounded-xl overflow-hidden">
          <table className="w-full">
            <thead>
              <tr className="border-b border-border">
                <th className="px-5 py-3 text-left text-xs font-semibold text-muted-foreground uppercase">Empresa</th>
                <th className="px-5 py-3 text-left text-xs font-semibold text-muted-foreground uppercase hidden sm:table-cell">Semana</th>
                <th className="px-5 py-3 text-right text-xs font-semibold text-muted-foreground uppercase hidden md:table-cell">Receita</th>
                <th className="px-5 py-3 text-right text-xs font-semibold text-muted-foreground uppercase">Taxa ({repasses[0]?.taxa_percentual ?? "3"}%)</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-muted-foreground uppercase">Comprovante</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-muted-foreground uppercase">Status</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-muted-foreground uppercase">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {filtered.map(rep => {
                const sc = STATUS_CFG[rep.status] ?? STATUS_CFG.pendente;
                const isLoading = atualizando === rep.id;
                return (
                  <tr key={rep.id} className="hover:bg-secondary/30 transition-colors">
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${sc.dot}`} />
                        <span className="text-sm font-semibold text-foreground">{rep.empresa_nome}</span>
                      </div>
                      {rep.pago_em && <p className="text-xs text-muted-foreground ml-4 mt-0.5">Pago em {new Date(rep.pago_em).toLocaleString("pt-BR")}</p>}
                    </td>
                    <td className="px-5 py-4 hidden sm:table-cell">
                      <p className="text-xs text-foreground/70">{fmtDate(rep.semana_inicio)} – {fmtDate(rep.semana_fim)}</p>
                    </td>
                    <td className="px-5 py-4 text-right hidden md:table-cell">
                      <span className="text-sm text-foreground/70">{fmtBRL(rep.receita_total)}</span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span className="text-sm font-bold text-foreground">{fmtBRL(rep.valor_repasse)}</span>
                    </td>
                    <td className="px-5 py-4 text-center">
                      {rep.comprovante_path ? (
                        <button onClick={() => setViewingComprovante(rep)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-500/15 text-blue-400 border border-blue-500/20 hover:bg-blue-500/25">
                          Ver
                        </button>
                      ) : <span className="text-xs text-muted-foreground/50">—</span>}
                    </td>
                    <td className="px-5 py-4 text-center">
                      <span className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold ${sc.color}`}>{sc.label}</span>
                    </td>
                    <td className="px-5 py-4 text-center">
                      <div className="flex items-center justify-center gap-2">
                        {rep.status !== "pago" && (
                          <button onClick={() => handlePagar(rep)} disabled={isLoading}
                            className="px-3 py-1.5 rounded-lg bg-green-500/15 text-green-400 border border-green-500/20 text-xs font-semibold hover:bg-green-500/25 disabled:opacity-50">
                            {isLoading ? "..." : "Pago ✓"}
                          </button>
                        )}
                        {rep.status === "pendente" && (
                          <button onClick={() => handleBloquear(rep)} disabled={isLoading}
                            className="px-3 py-1.5 rounded-lg bg-red-500/15 text-red-400 border border-red-500/20 text-xs font-semibold hover:bg-red-500/25 disabled:opacity-50">
                            Bloquear
                          </button>
                        )}
                        {rep.status === "bloqueado" && (
                          <button onClick={() => handlePagar(rep)} disabled={isLoading}
                            className="px-3 py-1.5 rounded-lg bg-blue-500/15 text-blue-400 border border-blue-500/20 text-xs font-semibold hover:bg-blue-500/25 disabled:opacity-50">
                            {isLoading ? "..." : "Reativar"}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr><td colSpan={7} className="px-5 py-12 text-center text-muted-foreground text-sm">Nenhum repasse encontrado.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {viewingComprovante && (
        <ComprovanteModal
          url={`${API}/repasses/${viewingComprovante.id}/comprovante`}
          nome={viewingComprovante.empresa_nome}
          onClose={() => setViewingComprovante(null)}
        />
      )}
    </div>
  );
}

function TabelaPro({ token, tipo }: { token: string | null; tipo?: string }) {
  const [repasses, setRepasses] = useState<RepassePro[]>([]);
  const [loading, setLoading] = useState(true);
  const [tipoTab, setTipoTab] = useState("todos");
  const [filterStatus, setFilterStatus] = useState("todos");
  const [atualizando, setAtualizando] = useState<number | null>(null);
  const [viewingUrl, setViewingUrl] = useState<{ url: string; nome: string } | null>(null);

  const fetch_ = async () => {
    setLoading(true);
    const r = await fetch(`${API}/repasses/pro`, { headers: authHeaders(token) });
    const d = await r.json();
    setRepasses(Array.isArray(d) ? d : []);
    setLoading(false);
  };
  useEffect(() => { fetch_(); }, [token]);

  const handlePagar = async (rep: RepassePro) => {
    if (!confirm(`Confirmar pagamento de ${fmtBRL(rep.valor_repasse)} para ${rep.profissional_nome}?`)) return;
    setAtualizando(rep.id);
    await fetch(`${API}/repasses/pro/${rep.id}/pagar`, { method: "PATCH", headers: authHeaders(token) });
    await fetch_();
    setAtualizando(null);
  };
  const handleBloquear = async (rep: RepassePro) => {
    if (!confirm(`Bloquear ${rep.profissional_nome}?`)) return;
    setAtualizando(rep.id);
    await fetch(`${API}/repasses/pro/${rep.id}/bloquear`, { method: "PATCH", headers: authHeaders(token) });
    await fetch_();
    setAtualizando(null);
  };

  const tipoAtual = tipo ?? tipoTab;
  const byTipo = tipoAtual === "todos" ? repasses : repasses.filter(r => r.tipo_profissional === tipoAtual);
  const filtered = byTipo.filter(r => filterStatus === "todos" || r.status === filterStatus);

  const totalPendente = byTipo.filter(r => r.status === "pendente").reduce((s, r) => s + Number(r.valor_repasse), 0);
  const totalPago = byTipo.filter(r => r.status === "pago").reduce((s, r) => s + Number(r.valor_repasse), 0);
  const totalBloqueado = byTipo.filter(r => r.status === "bloqueado").length;

  const TIPOS = ["todos", "motorista", "delivery", "entregador"];

  return (
    <div className="space-y-4">
      {/* Sub-tabs por módulo */}
      {!tipo && <div className="flex gap-2 flex-wrap">
        {TIPOS.map(t => (
          <button key={t} onClick={() => setTipoTab(t)}
            className={`px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${tipoTab === t ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground hover:text-foreground"}`}>
            {t === "todos" ? `Todos (${repasses.length})` : `${TIPO_LABELS[t]} (${repasses.filter(r => r.tipo_profissional === t).length})`}
          </button>
        ))}
      </div>}

      {/* Stats */}
      <div className="grid grid-cols-3 gap-4">
        <div className="bg-card border border-yellow-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-yellow-400">{fmtBRL(totalPendente)}</p>
          <p className="text-xs text-muted-foreground mt-1">{byTipo.filter(r => r.status === "pendente").length} pendentes</p>
        </div>
        <div className="bg-card border border-green-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-green-400">{fmtBRL(totalPago)}</p>
          <p className="text-xs text-muted-foreground mt-1">{byTipo.filter(r => r.status === "pago").length} pagos</p>
        </div>
        <div className="bg-card border border-red-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-red-400">{totalBloqueado}</p>
          <p className="text-xs text-muted-foreground mt-1">profissionais bloqueados</p>
        </div>
      </div>

      {/* Status filter */}
      <div className="flex gap-2">
        {["todos", "pendente", "aguardando", "pago", "bloqueado"].map(s => (
          <button key={s} onClick={() => setFilterStatus(s)}
            className={`px-3 py-2 rounded-lg text-xs font-semibold transition-colors capitalize ${filterStatus === s ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground hover:text-foreground"}`}>
            {s === "todos" ? "Todos" : STATUS_CFG[s]?.label}
            {s !== "todos" && ` (${byTipo.filter(r => r.status === s).length})`}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-48 text-muted-foreground gap-3">
          <div className="w-5 h-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          Carregando repasses...
        </div>
      ) : (
        <div className="bg-card border border-border rounded-xl overflow-hidden">
          <table className="w-full">
            <thead>
              <tr className="border-b border-border">
                <th className="px-5 py-3 text-left text-xs font-semibold text-muted-foreground uppercase">Profissional</th>
                <th className="px-5 py-3 text-left text-xs font-semibold text-muted-foreground uppercase hidden sm:table-cell">Semana</th>
                <th className="px-5 py-3 text-right text-xs font-semibold text-muted-foreground uppercase hidden md:table-cell">Ganhos</th>
                <th className="px-5 py-3 text-right text-xs font-semibold text-muted-foreground uppercase">Taxa (3%)</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-muted-foreground uppercase">Comprovante</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-muted-foreground uppercase">Status</th>
                <th className="px-5 py-3 text-center text-xs font-semibold text-muted-foreground uppercase">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {filtered.map(rep => {
                const sc = STATUS_CFG[rep.status] ?? STATUS_CFG.pendente;
                const isLoading = atualizando === rep.id;
                return (
                  <tr key={rep.id} className="hover:bg-secondary/30 transition-colors">
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${sc.dot}`} />
                        <div>
                          <p className="text-sm font-semibold text-foreground">{rep.profissional_nome}</p>
                          <p className="text-xs text-muted-foreground">{TIPO_LABELS[rep.tipo_profissional] || rep.tipo_profissional} · {rep.telefone}</p>
                        </div>
                      </div>
                      {rep.pago_em && <p className="text-xs text-muted-foreground ml-4 mt-0.5">Pago em {new Date(rep.pago_em).toLocaleString("pt-BR")}</p>}
                    </td>
                    <td className="px-5 py-4 hidden sm:table-cell">
                      <p className="text-xs text-foreground/70">{fmtDate(rep.semana_inicio)} – {fmtDate(rep.semana_fim)}</p>
                    </td>
                    <td className="px-5 py-4 text-right hidden md:table-cell">
                      <span className="text-sm text-foreground/70">{fmtBRL(rep.total_ganhos)}</span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span className="text-sm font-bold text-foreground">{fmtBRL(rep.valor_repasse)}</span>
                    </td>
                    <td className="px-5 py-4 text-center">
                      {rep.comprovante ? (
                        <button onClick={() => setViewingUrl({ url: rep.comprovante!, nome: rep.profissional_nome })}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-500/15 text-blue-400 border border-blue-500/20 hover:bg-blue-500/25">
                          Ver
                        </button>
                      ) : <span className="text-xs text-muted-foreground/50">—</span>}
                    </td>
                    <td className="px-5 py-4 text-center">
                      <span className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold ${sc.color}`}>{sc.label}</span>
                    </td>
                    <td className="px-5 py-4 text-center">
                      <div className="flex items-center justify-center gap-2">
                        {(rep.status === "aguardando" || rep.status === "pendente") && (
                          <button onClick={() => handlePagar(rep)} disabled={isLoading}
                            className="px-3 py-1.5 rounded-lg bg-green-500/15 text-green-400 border border-green-500/20 text-xs font-semibold hover:bg-green-500/25 disabled:opacity-50">
                            {isLoading ? "..." : "Pago ✓"}
                          </button>
                        )}
                        {rep.status === "pendente" && (
                          <button onClick={() => handleBloquear(rep)} disabled={isLoading}
                            className="px-3 py-1.5 rounded-lg bg-red-500/15 text-red-400 border border-red-500/20 text-xs font-semibold hover:bg-red-500/25 disabled:opacity-50">
                            Bloquear
                          </button>
                        )}
                        {rep.status === "bloqueado" && (
                          <button onClick={() => handlePagar(rep)} disabled={isLoading}
                            className="px-3 py-1.5 rounded-lg bg-blue-500/15 text-blue-400 border border-blue-500/20 text-xs font-semibold hover:bg-blue-500/25 disabled:opacity-50">
                            {isLoading ? "..." : "Reativar"}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr><td colSpan={7} className="px-5 py-12 text-center text-muted-foreground text-sm">Nenhum repasse encontrado.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {viewingUrl && (
        <ComprovanteModal url={viewingUrl.url} nome={viewingUrl.nome} onClose={() => setViewingUrl(null)} />
      )}
    </div>
  );
}

type RepasseManualItem = {
  id: number; module: string; reference_id: string; payment_source: string; method: string;
  gross_amount_cents: number; app_cents: number; mercado_pago_cents: number; profissional_cents: number; updated_at: string;
};
type RepasseManualPendente = {
  id: number; nome: string; telefone: string; tipo_profissional: string; pix_tipo?: string; pix_chave?: string;
  total_cents: number; itens: RepasseManualItem[];
};
type RepasseManualPago = {
  id: number; profissional_id: number; profissional_nome: string; tipo_profissional?: string; valor_cents: number; quantidade: number;
  observacao?: string; pago_em: string; itens: RepasseManualItem[];
};

const centavos = (c: number | string) => fmtBRL(Number(c || 0) / 100);
const SERVICO_LABELS: Record<string, string> = { motorista: "Corrida", entrega: "Entrega", food: "Pedido", ecommerce: "Pedido", servicos: "Agendamento", passagens: "Passagem" };
const MODULO_PARCEIRO: Record<string, string> = { food: "food", ecommerce: "ecommerce", servicos: "servicos", tur: "passagens" };
const formaPagamento = (i: RepasseManualItem) => i.payment_source === "wallet" ? "Carteira" : "Cartão";

function ItensManual({ itens }: { itens: RepasseManualItem[] }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="text-muted-foreground">
          <th className="px-3 py-2 text-left">Data</th>
          <th className="px-3 py-2 text-left">Serviço</th>
          <th className="px-3 py-2 text-left">Pagamento</th>
          <th className="px-3 py-2 text-right">Valor</th>
          <th className="px-3 py-2 text-right">GoTaxi</th>
          <th className="px-3 py-2 text-right">Mercado Pago</th>
          <th className="px-3 py-2 text-right">Repassar</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border/40">
        {itens.map(i => (
          <tr key={i.id}>
            <td className="px-3 py-2 text-foreground/70">{new Date(i.updated_at).toLocaleString("pt-BR")}</td>
            <td className="px-3 py-2 text-foreground/70">{SERVICO_LABELS[i.module] || "Corrida"} #{i.reference_id}</td>
            <td className="px-3 py-2 text-foreground/70">{formaPagamento(i)}</td>
            <td className="px-3 py-2 text-right text-foreground/70">{centavos(i.gross_amount_cents)}</td>
            <td className="px-3 py-2 text-right text-foreground/70">{centavos(i.app_cents)}</td>
            <td className="px-3 py-2 text-right text-foreground/70">{centavos(i.mercado_pago_cents)}</td>
            <td className="px-3 py-2 text-right font-semibold text-foreground">{centavos(i.profissional_cents)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function moduloItem(tipoProfissional: string | undefined, i: RepasseManualItem) {
  if (i.module === "motorista") return "motorista";
  return tipoProfissional === "delivery" ? "delivery" : "entrega";
}

function TabelaManual({ token, modulo, parceiros = false }: { token: string | null; modulo: string; parceiros?: boolean }) {
  const [todosPendentes, setPendentes] = useState<RepasseManualPendente[]>([]);
  const [todosPagos, setPagos] = useState<RepasseManualPago[]>([]);
  const rota = parceiros ? "repasses/manual-parceiros" : "repasses/manual";
  const doModulo = (tipo: string | undefined, i: RepasseManualItem) => parceiros ? i.module === MODULO_PARCEIRO[modulo] : moduloItem(tipo, i) === modulo;
  const pendentes = todosPendentes
    .map(p => {
      const itens = p.itens.filter(i => doModulo(p.tipo_profissional, i));
      return { ...p, itens, total_cents: itens.reduce((s, i) => s + Number(i.profissional_cents), 0) };
    })
    .filter(p => p.itens.length);
  const pagos = todosPagos.filter(r => r.itens.some(i => doModulo(r.tipo_profissional, i)));
  const [loading, setLoading] = useState(true);
  const [aberto, setAberto] = useState<string | null>(null);
  const [atualizando, setAtualizando] = useState<number | null>(null);

  const fetch_ = async () => {
    setLoading(true);
    const r = await fetch(`${API}/${rota}`, { headers: authHeaders(token) });
    const d = await r.json().catch(() => ({}));
    setPendentes(Array.isArray(d.pendentes) ? d.pendentes : []);
    setPagos(Array.isArray(d.pagos) ? d.pagos : []);
    setLoading(false);
  };
  useEffect(() => { fetch_(); }, [token]);

  const handlePagar = async (p: RepasseManualPendente) => {
    const observacao = prompt(`Confirmar repasse de ${centavos(p.total_cents)} para ${p.nome}?\nPix: ${p.pix_chave || "não cadastrado"}\n\nObservação (opcional):`, "");
    if (observacao === null) return;
    setAtualizando(p.id);
    const r = await fetch(`${API}/${rota}/${p.id}/pagar`, {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ transactionIds: p.itens.map(i => i.id), observacao }),
    });
    if (!r.ok) alert("Não foi possível marcar como pago. Atualize a página e tente de novo.");
    await fetch_();
    setAtualizando(null);
  };

  const totalPendente = pendentes.reduce((s, p) => s + p.total_cents, 0);
  const totalPago = pagos.reduce((s, p) => s + Number(p.valor_cents), 0);

  if (loading) return (
    <div className="flex items-center justify-center h-48 text-muted-foreground gap-3">
      <div className="w-5 h-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      Carregando repasses...
    </div>
  );

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        Pagamentos com cartão salvo ou Carteira entram na conta Mercado Pago da GoTaxi.
        {parceiros
          ? "O valor do parceiro (total menos a comissão da GoTaxi e a taxa do Mercado Pago) precisa ser repassado manualmente. Pix pelo app cai direto na conta do parceiro e não aparece aqui."
          : "O valor do profissional (92% no cartão, 96% na Carteira) precisa ser repassado manualmente."}
      </p>
      <div className="grid grid-cols-2 gap-4">
        <div className="bg-card border border-yellow-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-yellow-400">{centavos(totalPendente)}</p>
          <p className="text-xs text-muted-foreground mt-1">a repassar para {pendentes.length} {parceiros ? "parceiros" : "profissionais"}</p>
        </div>
        <div className="bg-card border border-green-500/20 rounded-xl p-4">
          <p className="text-xl font-bold text-green-400">{centavos(totalPago)}</p>
          <p className="text-xs text-muted-foreground mt-1">{pagos.length} repasses pagos</p>
        </div>
      </div>

      <div className="space-y-3">
        <h2 className="font-bold text-foreground">A repassar</h2>
        {pendentes.length === 0 && <p className="text-sm text-muted-foreground">Nenhum valor pendente.</p>}
        {pendentes.map(p => (
          <div key={p.id} className="bg-card border border-border rounded-xl overflow-hidden">
            <div className="flex items-center justify-between gap-4 px-5 py-4">
              <button onClick={() => setAberto(aberto === `p${p.id}` ? null : `p${p.id}`)} className="text-left flex-1">
                <p className="text-sm font-semibold text-foreground">{p.nome}</p>
                <p className="text-xs text-muted-foreground">
                  {TIPO_LABELS[p.tipo_profissional] || p.tipo_profissional} · {p.telefone} · Pix ({p.pix_tipo || "—"}): {p.pix_chave || "não cadastrado"}
                </p>
                <p className="text-xs text-primary mt-1">{aberto === `p${p.id}` ? "Ocultar" : "Ver"} {p.itens.length} serviços</p>
              </button>
              <span className="text-lg font-bold text-foreground">{centavos(p.total_cents)}</span>
              <button onClick={() => handlePagar(p)} disabled={atualizando === p.id}
                className="px-3 py-1.5 rounded-lg bg-green-500/15 text-green-400 border border-green-500/20 text-xs font-semibold hover:bg-green-500/25 disabled:opacity-50">
                {atualizando === p.id ? "..." : "Marcar como pago"}
              </button>
            </div>
            {aberto === `p${p.id}` && <div className="border-t border-border"><ItensManual itens={p.itens} /></div>}
          </div>
        ))}
      </div>

      <div className="space-y-3">
        <h2 className="font-bold text-foreground">Pagos</h2>
        {pagos.length === 0 && <p className="text-sm text-muted-foreground">Nenhum repasse pago ainda.</p>}
        {pagos.map(r => (
          <div key={r.id} className="bg-card border border-border rounded-xl overflow-hidden">
            <button onClick={() => setAberto(aberto === `r${r.id}` ? null : `r${r.id}`)}
              className="w-full flex items-center justify-between gap-4 px-5 py-4 text-left">
              <div>
                <p className="text-sm font-semibold text-foreground">{r.profissional_nome || `Profissional #${r.profissional_id}`}</p>
                <p className="text-xs text-muted-foreground">
                  Pago em {new Date(r.pago_em).toLocaleString("pt-BR")} · {r.quantidade} serviços{r.observacao ? ` · ${r.observacao}` : ""}
                </p>
              </div>
              <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold bg-green-500/15 text-green-400 border border-green-500/20">
                {centavos(r.valor_cents)}
              </span>
            </button>
            {aberto === `r${r.id}` && <div className="border-t border-border"><ItensManual itens={r.itens} /></div>}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Repasses() {
  const { token } = useAuth();
  const [aba, setAba] = useState("motorista");
  const modulo = MODULOS_REPASSE.find(m => m.id === aba)!;

  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Repasses a receber</h1>
        <p className="text-muted-foreground text-sm mt-1">
          Taxa de 3% que empresas e profissionais devem à GoTaxi pelo que receberam direto. Vencimento toda segunda-feira.
        </p>
      </div>
      <AbasModulos abas={MODULOS_REPASSE} atual={aba} onChange={setAba} />
      {modulo.pro ? <TabelaPro token={token} tipo={modulo.pro} /> : (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {modulo.id === "empresas" ? "Todas as empresas." : `Empresas com o módulo ${modulo.label} ativo.`} O valor semanal de cada empresa soma todos os módulos dela.
          </p>
          <TabelaPDV token={token} modulos={modulo.id === "empresas" ? undefined : modulo.empresa ?? [modulo.id]} />
        </div>
      )}
    </div>
  );
}

export function RepassesPagar() {
  const { token } = useAuth();
  const [aba, setAba] = useState("motorista");
  const modulo = MODULOS_REPASSE.find(m => m.id === aba)!;

  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Repasses a pagar</h1>
        <p className="text-muted-foreground text-sm mt-1">
          Pagamentos com Cartão ou Carteira: a GoTaxi recebeu o valor e deve repassar a parte do profissional ou da empresa.
        </p>
      </div>
      <AbasModulos abas={MODULOS_REPASSE.filter(m => m.id !== "empresas")} atual={aba} onChange={setAba} />
      <TabelaManual key={modulo.id} token={token} modulo={modulo.id} parceiros={!modulo.pro} />
    </div>
  );
}
