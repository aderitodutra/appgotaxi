import React, { useState, useEffect, useCallback } from "react";
import { useAuth } from "@/lib/auth";

const API = "/api/admin/financeiro-empresa";

type Aba = "resumo" | "lancamentos" | "contas" | "funcionarios" | "retiradas";
const ABAS: { key: Aba; label: string }[] = [
  { key: "resumo", label: "Resumo" },
  { key: "lancamentos", label: "Entradas e saídas" },
  { key: "contas", label: "Contas a pagar" },
  { key: "funcionarios", label: "Funcionários e salários" },
  { key: "retiradas", label: "Retiradas" },
];

const FORMAS: { valor: string; label: string }[] = [
  { valor: "pix", label: "Pix" }, { valor: "transferencia", label: "Transferência" }, { valor: "dinheiro", label: "Dinheiro" },
  { valor: "cartao", label: "Cartão" }, { valor: "boleto", label: "Boleto" }, { valor: "outro", label: "Outro" },
];
const nomeForma = (f: string | null) => FORMAS.find(x => x.valor === f)?.label || "—";

interface Categoria { id: number; nome: string; tipo: "entrada" | "saida" }
interface Lancamento {
  id: number | string; tipo: "entrada" | "saida"; data: string; valor: number; categoria: string; descricao: string | null;
  forma: string | null; favorecido: string | null; pessoa_id: number | null; pessoa_nome: string | null;
  comprovante_id: number | null; criado_por?: string | null; automatico?: boolean;
}
interface Conta {
  id: number; favorecido: string; categoria: string; descricao: string | null; valor: number; vencimento: string;
  recorrente: boolean; status: "aberta" | "paga" | "cancelada"; pago_em: string | null; comprovante_id: number | null; salario: boolean;
}
interface Pessoa {
  id: number; tipo: "funcionario" | "socio"; nome: string; cpf: string | null; cargo: string | null; salario: number;
  chave_pix: string | null; dia_pagamento: number | null; admissao: string | null; usuario_id: number | null;
  usuario_email: string | null; ativo: boolean; obs: string | null; pago_ano: number;
}
interface Resumo {
  mes: string; hoje: string; entradas: number; saidas: number; saldo: number; receitaGotaxi: number;
  aPagarMes: number; contasAbertasMes: number;
  vencendo: { id: number; favorecido: string; categoria: string; valor: number; vencimento: string }[];
  porCategoria: { tipo: "entrada" | "saida"; categoria: string; total: number }[];
}

const brl = (v: number) => (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dataBr = (d: string | null) => (d ? d.split("-").reverse().join("/") : "—");
const hojeBr = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
const inputCls = "w-full bg-background border border-border rounded-lg px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary";
const btnPrimario = "bg-primary text-primary-foreground px-5 py-2.5 rounded-lg text-sm font-semibold hover:bg-primary/90 transition-colors disabled:opacity-50";
const btnSec = "px-3 py-1.5 rounded-lg text-xs font-semibold border border-border text-foreground hover:bg-muted transition-colors disabled:opacity-50";

function Campo({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="space-y-1"><label className="text-xs font-medium text-muted-foreground">{label}</label>{children}</div>;
}

function Modal({ titulo, onClose, children }: { titulo: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-card border border-border rounded-xl p-5 w-full max-w-lg max-h-[90vh] overflow-y-auto space-y-4" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-foreground">{titulo}</h2>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground text-xl leading-none">×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

type FormLanc = { tipo: "entrada" | "saida"; data: string; valor: string; categoria: string; descricao: string; forma: string; favorecido: string; pessoa_id: string };
const lancVazio = (tipo: "entrada" | "saida" = "saida"): FormLanc => ({ tipo, data: hojeBr(), valor: "", categoria: "", descricao: "", forma: "pix", favorecido: "", pessoa_id: "" });

type FormPessoa = { id: number | null; tipo: "funcionario" | "socio"; nome: string; cpf: string; cargo: string; salario: string; chave_pix: string; dia_pagamento: string; admissao: string; usuario_id: string; ativo: boolean; obs: string };
const pessoaVazia = (tipo: "funcionario" | "socio"): FormPessoa => ({ id: null, tipo, nome: "", cpf: "", cargo: "", salario: "", chave_pix: "", dia_pagamento: "5", admissao: "", usuario_id: "", ativo: true, obs: "" });

export default function FinanceiroEmpresa() {
  const { token } = useAuth();
  const [aba, setAba] = useState<Aba>("resumo");
  const [mes, setMes] = useState(hojeBr().slice(0, 7));
  const [resumo, setResumo] = useState<Resumo | null>(null);
  const [lancamentos, setLancamentos] = useState<Lancamento[]>([]);
  const [contas, setContas] = useState<Conta[]>([]);
  const [pessoas, setPessoas] = useState<Pessoa[]>([]);
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [logins, setLogins] = useState<{ id: number; nome: string; email: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [filtroTipo, setFiltroTipo] = useState<"" | "entrada" | "saida">("");

  const [formLanc, setFormLanc] = useState<FormLanc | null>(null);
  const [arquivo, setArquivo] = useState<File | null>(null);
  const [formConta, setFormConta] = useState<{ favorecido: string; categoria: string; descricao: string; valor: string; vencimento: string; recorrente: boolean } | null>(null);
  const [pagando, setPagando] = useState<{ conta: Conta; data: string; forma: string } | null>(null);
  const [formPessoa, setFormPessoa] = useState<FormPessoa | null>(null);
  const [novaCat, setNovaCat] = useState<{ nome: string; tipo: "entrada" | "saida" } | null>(null);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");

  const auth = { Authorization: `Bearer ${token}` };
  const json = { ...auth, "Content-Type": "application/json" };

  const carregar = useCallback(async () => {
    setLoading(true);
    const get = async (url: string) => { try { const r = await fetch(url, { headers: auth }); return r.ok ? r.json() : null; } catch { return null; } };
    const [r, l, c, p, cat, lg] = await Promise.all([
      get(`${API}/resumo?mes=${mes}`), get(`${API}/lancamentos?mes=${mes}`), get(`${API}/contas?mes=${mes}`),
      get(`${API}/pessoas`), get(`${API}/categorias`), get(`${API}/logins-admin`),
    ]);
    setResumo(r); setLancamentos(l || []); setContas(c || []); setPessoas(p || []); setCategorias(cat || []); setLogins(lg || []);
    setLoading(false);
  }, [token, mes]);

  useEffect(() => { carregar(); }, [carregar]);

  const enviar = async (url: string, opts: RequestInit): Promise<boolean> => {
    setSalvando(true); setErro("");
    try {
      const r = await fetch(url, opts);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setErro(d.error || "Não foi possível salvar."); return false; }
      await carregar();
      return true;
    } catch { setErro("Falha de conexão."); return false; }
    finally { setSalvando(false); }
  };

  const abrirComprovante = async (id: number) => {
    const janela = window.open("", "_blank");
    try {
      const r = await fetch(`${API}/comprovantes/${id}`, { headers: auth });
      if (!r.ok) throw new Error();
      const url = URL.createObjectURL(await r.blob());
      if (janela) janela.location.href = url; else window.location.href = url;
    } catch { janela?.close(); alert("Não foi possível abrir o comprovante."); }
  };

  const exportar = async () => {
    try {
      const r = await fetch(`${API}/exportar?mes=${mes}`, { headers: auth });
      if (!r.ok) throw new Error();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await r.blob());
      a.download = `financeiro-${mes}.csv`;
      a.click();
    } catch { alert("Não foi possível exportar."); }
  };

  const salvarLancamento = async () => {
    if (!formLanc) return;
    const fd = new FormData();
    Object.entries(formLanc).forEach(([k, v]) => fd.append(k, v));
    if (arquivo) fd.append("comprovante", arquivo);
    if (await enviar(`${API}/lancamentos`, { method: "POST", headers: auth, body: fd })) { setFormLanc(null); setArquivo(null); }
  };

  const excluirLancamento = async (l: Lancamento) => {
    if (!confirm(`Excluir ${l.tipo === "entrada" ? "a entrada" : "a saída"} de ${brl(l.valor)} (${l.categoria}) de ${dataBr(l.data)}?`)) return;
    await enviar(`${API}/lancamentos/${l.id}`, { method: "DELETE", headers: auth });
  };

  const salvarConta = async () => {
    if (!formConta) return;
    if (await enviar(`${API}/contas`, { method: "POST", headers: json, body: JSON.stringify(formConta) })) setFormConta(null);
  };

  const pagarConta = async () => {
    if (!pagando) return;
    const fd = new FormData();
    fd.append("data", pagando.data); fd.append("forma", pagando.forma);
    if (arquivo) fd.append("comprovante", arquivo);
    if (await enviar(`${API}/contas/${pagando.conta.id}/pagar`, { method: "POST", headers: auth, body: fd })) { setPagando(null); setArquivo(null); }
  };

  const cancelarConta = async (c: Conta) => {
    if (!confirm(`Cancelar a conta de ${brl(c.valor)} para ${c.favorecido}?`)) return;
    await enviar(`${API}/contas/${c.id}/cancelar`, { method: "POST", headers: auth });
  };

  const salvarPessoa = async () => {
    if (!formPessoa) return;
    const { id, ...dados } = formPessoa;
    const ok = await enviar(id ? `${API}/pessoas/${id}` : `${API}/pessoas`, { method: id ? "PATCH" : "POST", headers: json, body: JSON.stringify(dados) });
    if (ok) setFormPessoa(null);
  };

  const salvarCategoria = async () => {
    if (!novaCat) return;
    if (await enviar(`${API}/categorias`, { method: "POST", headers: json, body: JSON.stringify(novaCat) })) {
      if (formLanc) setFormLanc({ ...formLanc, categoria: novaCat.nome.trim() });
      setNovaCat(null);
    }
  };

  const editarPessoa = (p: Pessoa) => setFormPessoa({
    id: p.id, tipo: p.tipo, nome: p.nome, cpf: p.cpf || "", cargo: p.cargo || "", salario: p.salario ? String(p.salario) : "",
    chave_pix: p.chave_pix || "", dia_pagamento: p.dia_pagamento ? String(p.dia_pagamento) : "", admissao: p.admissao || "",
    usuario_id: p.usuario_id ? String(p.usuario_id) : "", ativo: p.ativo, obs: p.obs || "",
  });

  const novoLancamento = (base: Partial<FormLanc> = {}) => { setErro(""); setArquivo(null); setFormLanc({ ...lancVazio(base.tipo || "saida"), ...base }); };

  const catsDoTipo = (tipo: "entrada" | "saida") => categorias.filter(c => c.tipo === tipo && c.nome !== "Receita GoTaxi");
  const funcionarios = pessoas.filter(p => p.tipo === "funcionario");
  const socios = pessoas.filter(p => p.tipo === "socio");
  const retiradas = lancamentos.filter(l => l.tipo === "saida" && l.categoria.startsWith("Retirada"));
  const lancFiltrados = lancamentos.filter(l => !filtroTipo || l.tipo === filtroTipo);
  const hoje = hojeBr();
  const statusConta = (c: Conta) => c.status === "aberta" && c.vencimento < hoje ? "vencida" : c.status;
  const corStatus: Record<string, string> = {
    aberta: "bg-blue-500/15 text-blue-400", vencida: "bg-red-500/15 text-red-400",
    paga: "bg-green-500/15 text-green-400", cancelada: "bg-muted text-muted-foreground",
  };

  const inputArquivo = (
    <Campo label="Comprovante (foto ou PDF, até 5 MB)">
      <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={e => setArquivo(e.target.files?.[0] || null)}
        className="w-full text-sm text-muted-foreground file:mr-3 file:px-3 file:py-1.5 file:rounded-lg file:border-0 file:bg-primary/15 file:text-primary file:font-semibold" />
    </Campo>
  );

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Financeiro da Empresa</h1>
          <p className="text-sm text-muted-foreground mt-1">Caixa da GoTaxi: entradas, saídas, contas, salários e retiradas. Não mexe nos repasses dos parceiros.</p>
        </div>
        <div className="flex items-center gap-2">
          <input type="month" value={mes} onChange={e => e.target.value && setMes(e.target.value)} className="bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground" />
          <button onClick={exportar} className={btnSec}>Exportar Excel</button>
        </div>
      </div>

      <div className="flex gap-1 overflow-x-auto border-b border-border">
        {ABAS.map(a => (
          <button key={a.key} onClick={() => setAba(a.key)}
            className={`px-4 py-2 text-sm font-medium whitespace-nowrap border-b-2 -mb-px transition-colors ${aba === a.key ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            {a.label}
          </button>
        ))}
      </div>

      {loading && !resumo ? <p className="text-sm text-muted-foreground">Carregando...</p> : (
        <>
          {aba === "resumo" && resumo && (
            <div className="space-y-6">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {[
                  { t: "Entradas", v: resumo.entradas, c: "text-green-400", s: `Receita GoTaxi: ${brl(resumo.receitaGotaxi)}` },
                  { t: "Saídas", v: resumo.saidas, c: "text-red-400", s: "Pagas no mês" },
                  { t: "Saldo", v: resumo.saldo, c: resumo.saldo >= 0 ? "text-green-400" : "text-red-400", s: "Entradas menos saídas" },
                  { t: "A pagar no mês", v: resumo.aPagarMes, c: "text-yellow-400", s: `${resumo.contasAbertasMes} conta(s) em aberto` },
                ].map(k => (
                  <div key={k.t} className="bg-card border border-border rounded-xl p-4">
                    <p className="text-xs text-muted-foreground">{k.t}</p>
                    <p className={`text-2xl font-bold mt-1 ${k.c}`}>{brl(k.v)}</p>
                    <p className="text-xs text-muted-foreground mt-1">{k.s}</p>
                  </div>
                ))}
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="bg-card border border-border rounded-xl p-4">
                  <p className="text-sm font-semibold text-foreground mb-3">Contas vencendo nos próximos 7 dias</p>
                  {resumo.vencendo.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma conta para os próximos 7 dias.</p> : (
                    <div className="space-y-2">
                      {resumo.vencendo.map(c => (
                        <div key={c.id} className="flex items-center justify-between text-sm gap-2">
                          <span className="text-foreground truncate">{c.favorecido} <span className="text-muted-foreground">· {c.categoria}</span></span>
                          <span className={`whitespace-nowrap ${c.vencimento < resumo.hoje ? "text-red-400" : "text-muted-foreground"}`}>{dataBr(c.vencimento)} · {brl(c.valor)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="bg-card border border-border rounded-xl p-4">
                  <p className="text-sm font-semibold text-foreground mb-3">Por categoria</p>
                  {resumo.porCategoria.length === 0 ? <p className="text-sm text-muted-foreground">Sem movimento neste mês.</p> : (
                    <div className="space-y-2">
                      {resumo.porCategoria.map(c => (
                        <div key={c.tipo + c.categoria} className="flex items-center justify-between text-sm">
                          <span className="text-foreground">{c.categoria}</span>
                          <span className={c.tipo === "entrada" ? "text-green-400" : "text-red-400"}>{c.tipo === "entrada" ? "+" : "−"} {brl(c.total)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {aba === "lancamentos" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex gap-1">
                  {([["", "Todos"], ["entrada", "Entradas"], ["saida", "Saídas"]] as const).map(([v, l]) => (
                    <button key={v} onClick={() => setFiltroTipo(v)}
                      className={`px-3 py-1 rounded-full text-xs font-semibold ${filtroTipo === v ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{l}</button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <button onClick={() => novoLancamento({ tipo: "entrada" })} className={btnSec}>+ Entrada</button>
                  <button onClick={() => novoLancamento({ tipo: "saida" })} className={btnPrimario}>+ Saída</button>
                </div>
              </div>
              <div className="bg-card border border-border rounded-xl overflow-x-auto">
                <table className="w-full text-sm min-w-[760px]">
                  <thead><tr className="border-b border-border text-xs text-muted-foreground text-left">
                    <th className="px-4 py-2.5">Data</th><th className="px-4 py-2.5">Categoria</th><th className="px-4 py-2.5">De quem / Para quem</th>
                    <th className="px-4 py-2.5">Forma</th><th className="px-4 py-2.5 text-right">Valor</th><th className="px-4 py-2.5"></th>
                  </tr></thead>
                  <tbody>
                    {lancFiltrados.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-muted-foreground">Nenhum lançamento neste mês.</td></tr>}
                    {lancFiltrados.map(l => (
                      <tr key={l.id} className="border-b border-border last:border-0 align-top">
                        <td className="px-4 py-2.5 whitespace-nowrap text-foreground">{dataBr(l.data)}</td>
                        <td className="px-4 py-2.5">
                          <p className="text-foreground">{l.categoria}{l.automatico && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-primary/15 text-primary">automático</span>}</p>
                          {l.descricao && <p className="text-xs text-muted-foreground mt-0.5">{l.descricao}</p>}
                        </td>
                        <td className="px-4 py-2.5 text-foreground">{l.pessoa_nome || l.favorecido || "—"}</td>
                        <td className="px-4 py-2.5 text-muted-foreground">{nomeForma(l.forma)}</td>
                        <td className={`px-4 py-2.5 text-right whitespace-nowrap font-semibold ${l.tipo === "entrada" ? "text-green-400" : "text-red-400"}`}>{l.tipo === "entrada" ? "+" : "−"} {brl(l.valor)}</td>
                        <td className="px-4 py-2.5 text-right whitespace-nowrap space-x-2">
                          {l.comprovante_id && <button onClick={() => abrirComprovante(l.comprovante_id!)} className="text-xs text-primary hover:underline">Comprovante</button>}
                          {!l.automatico && <button onClick={() => excluirLancamento(l)} className="text-xs text-red-400 hover:underline">Excluir</button>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {aba === "contas" && (
            <div className="space-y-4">
              <div className="flex justify-end">
                <button onClick={() => { setErro(""); setFormConta({ favorecido: "", categoria: "", descricao: "", valor: "", vencimento: hoje, recorrente: false }); }} className={btnPrimario}>+ Nova conta</button>
              </div>
              <div className="bg-card border border-border rounded-xl overflow-x-auto">
                <table className="w-full text-sm min-w-[720px]">
                  <thead><tr className="border-b border-border text-xs text-muted-foreground text-left">
                    <th className="px-4 py-2.5">Vencimento</th><th className="px-4 py-2.5">Favorecido</th><th className="px-4 py-2.5">Categoria</th>
                    <th className="px-4 py-2.5 text-right">Valor</th><th className="px-4 py-2.5">Status</th><th className="px-4 py-2.5"></th>
                  </tr></thead>
                  <tbody>
                    {contas.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-muted-foreground">Nenhuma conta neste mês.</td></tr>}
                    {contas.map(c => {
                      const st = statusConta(c);
                      return (
                        <tr key={c.id} className="border-b border-border last:border-0 align-top">
                          <td className="px-4 py-2.5 whitespace-nowrap text-foreground">{dataBr(c.vencimento)}</td>
                          <td className="px-4 py-2.5">
                            <p className="text-foreground">{c.favorecido}</p>
                            {c.descricao && <p className="text-xs text-muted-foreground mt-0.5">{c.descricao}</p>}
                          </td>
                          <td className="px-4 py-2.5 text-muted-foreground">{c.categoria}{c.recorrente && " · todo mês"}</td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap font-semibold text-foreground">{brl(c.valor)}</td>
                          <td className="px-4 py-2.5">
                            <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${corStatus[st]}`}>{st}</span>
                            {c.pago_em && <p className="text-xs text-muted-foreground mt-1">em {dataBr(c.pago_em)}</p>}
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap space-x-2">
                            {c.status === "aberta" && <button onClick={() => { setErro(""); setArquivo(null); setPagando({ conta: c, data: hoje, forma: "pix" }); }} className="text-xs font-semibold text-primary hover:underline">Pagar</button>}
                            {c.status === "aberta" && <button onClick={() => cancelarConta(c)} className="text-xs text-red-400 hover:underline">Cancelar</button>}
                            {c.comprovante_id && <button onClick={() => abrirComprovante(c.comprovante_id!)} className="text-xs text-primary hover:underline">Comprovante</button>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-muted-foreground">O salário de cada funcionário ativo vira uma conta a pagar todo mês, no dia de pagamento do cadastro.</p>
            </div>
          )}

          {aba === "funcionarios" && (
            <div className="space-y-4">
              <div className="flex justify-end">
                <button onClick={() => { setErro(""); setFormPessoa(pessoaVazia("funcionario")); }} className={btnPrimario}>+ Novo funcionário</button>
              </div>
              <div className="bg-card border border-border rounded-xl overflow-x-auto">
                <table className="w-full text-sm min-w-[720px]">
                  <thead><tr className="border-b border-border text-xs text-muted-foreground text-left">
                    <th className="px-4 py-2.5">Nome</th><th className="px-4 py-2.5">Cargo</th><th className="px-4 py-2.5 text-right">Salário</th>
                    <th className="px-4 py-2.5">Pagamento</th><th className="px-4 py-2.5 text-right">Pago no ano</th><th className="px-4 py-2.5"></th>
                  </tr></thead>
                  <tbody>
                    {funcionarios.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-muted-foreground">Nenhum funcionário cadastrado.</td></tr>}
                    {funcionarios.map(p => (
                      <tr key={p.id} className={`border-b border-border last:border-0 ${p.ativo ? "" : "opacity-50"}`}>
                        <td className="px-4 py-2.5">
                          <p className="text-foreground">{p.nome}{!p.ativo && " (inativo)"}</p>
                          <p className="text-xs text-muted-foreground">{[p.cpf, p.chave_pix && `Pix: ${p.chave_pix}`, p.usuario_email && `Login: ${p.usuario_email}`].filter(Boolean).join(" · ")}</p>
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">{p.cargo || "—"}</td>
                        <td className="px-4 py-2.5 text-right text-foreground">{brl(p.salario)}</td>
                        <td className="px-4 py-2.5 text-muted-foreground">{p.dia_pagamento ? `Dia ${p.dia_pagamento}` : "Dia 5"}</td>
                        <td className="px-4 py-2.5 text-right text-foreground">{brl(p.pago_ano)}</td>
                        <td className="px-4 py-2.5 text-right whitespace-nowrap space-x-2">
                          <button onClick={() => novoLancamento({ tipo: "saida", categoria: "Vale / Adiantamento", pessoa_id: String(p.id), favorecido: p.nome })} className="text-xs text-primary hover:underline">Vale / bônus</button>
                          <button onClick={() => { setErro(""); editarPessoa(p); }} className="text-xs text-primary hover:underline">Editar</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {aba === "retiradas" && (
            <div className="space-y-4">
              <div className="flex justify-end gap-2">
                <button onClick={() => { setErro(""); setFormPessoa(pessoaVazia("socio")); }} className={btnSec}>+ Sócio / investidor</button>
                <button onClick={() => novoLancamento({ tipo: "saida", categoria: "Retirada do admin" })} className={btnPrimario}>+ Nova retirada</button>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {socios.length === 0 && <p className="text-sm text-muted-foreground">Cadastre você e os investidores para separar as retiradas por pessoa.</p>}
                {socios.map(p => {
                  const noMes = retiradas.filter(l => l.pessoa_id === p.id).reduce((t, l) => t + l.valor, 0);
                  return (
                    <div key={p.id} className={`bg-card border border-border rounded-xl p-4 ${p.ativo ? "" : "opacity-50"}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-sm font-semibold text-foreground">{p.nome}</p>
                          <p className="text-xs text-muted-foreground">{p.cargo || "Sócio / investidor"}</p>
                        </div>
                        <button onClick={() => { setErro(""); editarPessoa(p); }} className="text-xs text-primary hover:underline">Editar</button>
                      </div>
                      <div className="flex justify-between mt-3 text-sm"><span className="text-muted-foreground">No mês</span><span className="text-foreground font-semibold">{brl(noMes)}</span></div>
                      <div className="flex justify-between text-sm"><span className="text-muted-foreground">No ano</span><span className="text-foreground font-semibold">{brl(p.pago_ano)}</span></div>
                    </div>
                  );
                })}
              </div>
              <div className="bg-card border border-border rounded-xl overflow-x-auto">
                <table className="w-full text-sm min-w-[600px]">
                  <thead><tr className="border-b border-border text-xs text-muted-foreground text-left">
                    <th className="px-4 py-2.5">Data</th><th className="px-4 py-2.5">Quem</th><th className="px-4 py-2.5">Tipo</th>
                    <th className="px-4 py-2.5 text-right">Valor</th><th className="px-4 py-2.5"></th>
                  </tr></thead>
                  <tbody>
                    {retiradas.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">Nenhuma retirada neste mês.</td></tr>}
                    {retiradas.map(l => (
                      <tr key={l.id} className="border-b border-border last:border-0">
                        <td className="px-4 py-2.5 text-foreground">{dataBr(l.data)}</td>
                        <td className="px-4 py-2.5 text-foreground">{l.pessoa_nome || l.favorecido || "—"}</td>
                        <td className="px-4 py-2.5 text-muted-foreground">{l.categoria}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-red-400">{brl(l.valor)}</td>
                        <td className="px-4 py-2.5 text-right space-x-2">
                          {l.comprovante_id && <button onClick={() => abrirComprovante(l.comprovante_id!)} className="text-xs text-primary hover:underline">Comprovante</button>}
                          <button onClick={() => excluirLancamento(l)} className="text-xs text-red-400 hover:underline">Excluir</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {formLanc && (
        <Modal titulo={formLanc.tipo === "entrada" ? "Nova entrada" : "Nova saída"} onClose={() => setFormLanc(null)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Campo label="Tipo">
              <select className={inputCls} value={formLanc.tipo} onChange={e => setFormLanc({ ...formLanc, tipo: e.target.value as any, categoria: "" })}>
                <option value="entrada">Entrada</option><option value="saida">Saída</option>
              </select>
            </Campo>
            <Campo label="Data"><input type="date" className={inputCls} value={formLanc.data} onChange={e => setFormLanc({ ...formLanc, data: e.target.value })} /></Campo>
            <Campo label="Valor (R$)"><input inputMode="decimal" className={inputCls} placeholder="0,00" value={formLanc.valor} onChange={e => setFormLanc({ ...formLanc, valor: e.target.value })} /></Campo>
            <Campo label="Forma">
              <select className={inputCls} value={formLanc.forma} onChange={e => setFormLanc({ ...formLanc, forma: e.target.value })}>
                {FORMAS.map(f => <option key={f.valor} value={f.valor}>{f.label}</option>)}
              </select>
            </Campo>
            <div className="sm:col-span-2">
              <Campo label="Categoria">
                <div className="flex gap-2">
                  <select className={inputCls} value={formLanc.categoria} onChange={e => setFormLanc({ ...formLanc, categoria: e.target.value })}>
                    <option value="">Escolha...</option>
                    {catsDoTipo(formLanc.tipo).map(c => <option key={c.id} value={c.nome}>{c.nome}</option>)}
                  </select>
                  <button type="button" onClick={() => setNovaCat({ nome: "", tipo: formLanc.tipo })} className={btnSec}>+ Nova</button>
                </div>
              </Campo>
            </div>
            {novaCat && (
              <div className="sm:col-span-2 flex gap-2">
                <input className={inputCls} placeholder="Nome da nova categoria" value={novaCat.nome} maxLength={60} onChange={e => setNovaCat({ ...novaCat, nome: e.target.value })} />
                <button type="button" onClick={salvarCategoria} disabled={salvando} className={btnSec}>Criar</button>
              </div>
            )}
            <Campo label="Pessoa cadastrada (opcional)">
              <select className={inputCls} value={formLanc.pessoa_id} onChange={e => {
                const p = pessoas.find(x => String(x.id) === e.target.value);
                setFormLanc({ ...formLanc, pessoa_id: e.target.value, favorecido: p ? p.nome : formLanc.favorecido });
              }}>
                <option value="">Nenhuma</option>
                {pessoas.filter(p => p.ativo || String(p.id) === formLanc.pessoa_id).map(p => <option key={p.id} value={p.id}>{p.nome} ({p.tipo === "socio" ? "sócio/investidor" : "funcionário"})</option>)}
              </select>
            </Campo>
            <Campo label={formLanc.tipo === "entrada" ? "De quem veio" : "Para quem foi"}>
              <input className={inputCls} value={formLanc.favorecido} maxLength={160} onChange={e => setFormLanc({ ...formLanc, favorecido: e.target.value })} />
            </Campo>
            <div className="sm:col-span-2">
              <Campo label="Descrição"><input className={inputCls} value={formLanc.descricao} maxLength={500} onChange={e => setFormLanc({ ...formLanc, descricao: e.target.value })} /></Campo>
            </div>
            <div className="sm:col-span-2">{inputArquivo}</div>
          </div>
          {erro && <p className="text-sm text-red-400">{erro}</p>}
          <div className="flex justify-end gap-2">
            <button onClick={() => setFormLanc(null)} className={btnSec}>Cancelar</button>
            <button onClick={salvarLancamento} disabled={salvando} className={btnPrimario}>{salvando ? "Salvando..." : "Salvar"}</button>
          </div>
        </Modal>
      )}

      {formConta && (
        <Modal titulo="Nova conta a pagar" onClose={() => setFormConta(null)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2"><Campo label="Favorecido (para quem)"><input className={inputCls} value={formConta.favorecido} maxLength={160} onChange={e => setFormConta({ ...formConta, favorecido: e.target.value })} /></Campo></div>
            <Campo label="Valor (R$)"><input inputMode="decimal" className={inputCls} placeholder="0,00" value={formConta.valor} onChange={e => setFormConta({ ...formConta, valor: e.target.value })} /></Campo>
            <Campo label="Vencimento"><input type="date" className={inputCls} value={formConta.vencimento} onChange={e => setFormConta({ ...formConta, vencimento: e.target.value })} /></Campo>
            <div className="sm:col-span-2">
              <Campo label="Categoria">
                <select className={inputCls} value={formConta.categoria} onChange={e => setFormConta({ ...formConta, categoria: e.target.value })}>
                  <option value="">Escolha...</option>
                  {catsDoTipo("saida").map(c => <option key={c.id} value={c.nome}>{c.nome}</option>)}
                </select>
              </Campo>
            </div>
            <div className="sm:col-span-2"><Campo label="Descrição"><input className={inputCls} value={formConta.descricao} maxLength={500} onChange={e => setFormConta({ ...formConta, descricao: e.target.value })} /></Campo></div>
            <label className="sm:col-span-2 flex items-center gap-2 text-sm text-foreground">
              <input type="checkbox" checked={formConta.recorrente} onChange={e => setFormConta({ ...formConta, recorrente: e.target.checked })} />
              Repetir todo mês (ao pagar, cria a do mês seguinte)
            </label>
          </div>
          {erro && <p className="text-sm text-red-400">{erro}</p>}
          <div className="flex justify-end gap-2">
            <button onClick={() => setFormConta(null)} className={btnSec}>Cancelar</button>
            <button onClick={salvarConta} disabled={salvando} className={btnPrimario}>{salvando ? "Salvando..." : "Salvar"}</button>
          </div>
        </Modal>
      )}

      {pagando && (
        <Modal titulo={`Pagar ${brl(pagando.conta.valor)} — ${pagando.conta.favorecido}`} onClose={() => setPagando(null)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Campo label="Data do pagamento"><input type="date" className={inputCls} value={pagando.data} onChange={e => setPagando({ ...pagando, data: e.target.value })} /></Campo>
            <Campo label="Forma">
              <select className={inputCls} value={pagando.forma} onChange={e => setPagando({ ...pagando, forma: e.target.value })}>
                {FORMAS.map(f => <option key={f.valor} value={f.valor}>{f.label}</option>)}
              </select>
            </Campo>
            <div className="sm:col-span-2">{inputArquivo}</div>
          </div>
          <p className="text-xs text-muted-foreground">A conta vira uma saída em Entradas e saídas.</p>
          {erro && <p className="text-sm text-red-400">{erro}</p>}
          <div className="flex justify-end gap-2">
            <button onClick={() => setPagando(null)} className={btnSec}>Cancelar</button>
            <button onClick={pagarConta} disabled={salvando} className={btnPrimario}>{salvando ? "Salvando..." : "Confirmar pagamento"}</button>
          </div>
        </Modal>
      )}

      {formPessoa && (
        <Modal titulo={`${formPessoa.id ? "Editar" : "Novo"} ${formPessoa.tipo === "socio" ? "sócio / investidor" : "funcionário"}`} onClose={() => setFormPessoa(null)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2"><Campo label="Nome"><input className={inputCls} value={formPessoa.nome} maxLength={120} onChange={e => setFormPessoa({ ...formPessoa, nome: e.target.value })} /></Campo></div>
            <Campo label="CPF"><input className={inputCls} value={formPessoa.cpf} maxLength={20} onChange={e => setFormPessoa({ ...formPessoa, cpf: e.target.value })} /></Campo>
            <Campo label={formPessoa.tipo === "socio" ? "Papel (ex.: Admin, Investidor)" : "Cargo"}><input className={inputCls} value={formPessoa.cargo} maxLength={60} onChange={e => setFormPessoa({ ...formPessoa, cargo: e.target.value })} /></Campo>
            {formPessoa.tipo === "funcionario" && (<>
              <Campo label="Salário (R$)"><input inputMode="decimal" className={inputCls} placeholder="0,00" value={formPessoa.salario} onChange={e => setFormPessoa({ ...formPessoa, salario: e.target.value })} /></Campo>
              <Campo label="Dia do pagamento"><input type="number" min={1} max={31} className={inputCls} value={formPessoa.dia_pagamento} onChange={e => setFormPessoa({ ...formPessoa, dia_pagamento: e.target.value })} /></Campo>
              <Campo label="Admissão"><input type="date" className={inputCls} value={formPessoa.admissao} onChange={e => setFormPessoa({ ...formPessoa, admissao: e.target.value })} /></Campo>
              <Campo label="Login do Admin (opcional)">
                <select className={inputCls} value={formPessoa.usuario_id} onChange={e => setFormPessoa({ ...formPessoa, usuario_id: e.target.value })}>
                  <option value="">Sem login</option>
                  {logins.map(l => <option key={l.id} value={l.id}>{l.nome} ({l.email})</option>)}
                </select>
              </Campo>
            </>)}
            <div className="sm:col-span-2"><Campo label="Chave Pix"><input className={inputCls} value={formPessoa.chave_pix} maxLength={120} onChange={e => setFormPessoa({ ...formPessoa, chave_pix: e.target.value })} /></Campo></div>
            <div className="sm:col-span-2"><Campo label="Observação"><input className={inputCls} value={formPessoa.obs} maxLength={500} onChange={e => setFormPessoa({ ...formPessoa, obs: e.target.value })} /></Campo></div>
            {formPessoa.id && (
              <label className="sm:col-span-2 flex items-center gap-2 text-sm text-foreground">
                <input type="checkbox" checked={formPessoa.ativo} onChange={e => setFormPessoa({ ...formPessoa, ativo: e.target.checked })} />
                Ativo {formPessoa.tipo === "funcionario" && "(inativo não gera salário)"}
              </label>
            )}
          </div>
          {erro && <p className="text-sm text-red-400">{erro}</p>}
          <div className="flex justify-end gap-2">
            <button onClick={() => setFormPessoa(null)} className={btnSec}>Cancelar</button>
            <button onClick={salvarPessoa} disabled={salvando} className={btnPrimario}>{salvando ? "Salvando..." : "Salvar"}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
