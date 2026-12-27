import React, { useState, useEffect, useCallback } from "react";
import { useAuth } from "@/lib/auth";
import { AREAS_FUNCIONARIO, type NivelAcesso } from "@/lib/permissoes";

const API = "/api/admin/funcionarios";

type Permissoes = Record<string, NivelAcesso>;

interface Funcionario {
  id: number;
  nome: string;
  email: string;
  cargo: string | null;
  ativo: boolean;
  permissoes: Permissoes;
}

type Form = { id: number | null; nome: string; email: string; cargo: string; senha: string; permissoes: Permissoes };

const FORM_VAZIO: Form = { id: null, nome: "", email: "", cargo: "", senha: "", permissoes: {} };

const NIVEIS: { valor: "" | NivelAcesso; label: string }[] = [
  { valor: "", label: "Sem acesso" },
  { valor: "ver", label: "Só ver" },
  { valor: "alterar", label: "Ver e alterar" },
];

const inputCls = "w-full bg-background border border-border rounded-lg px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary";

export default function Funcionarios() {
  const { token } = useAuth();
  const [lista, setLista] = useState<Funcionario[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<Form | null>(null);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState("");

  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

  const load = useCallback(async () => {
    try {
      const res = await fetch(API, { headers });
      if (res.ok) setLista(await res.json());
    } catch {}
    setLoading(false);
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const setNivel = (area: string, nivel: "" | NivelAcesso) => {
    if (!form) return;
    const permissoes = { ...form.permissoes };
    if (nivel) permissoes[area] = nivel; else delete permissoes[area];
    setForm({ ...form, permissoes });
  };

  const salvar = async () => {
    if (!form) return;
    setErro("");
    if (!form.nome.trim()) return setErro("Informe o nome.");
    if (!form.id && !form.email.trim()) return setErro("Informe o e-mail.");
    if (!form.id && form.senha.length < 8) return setErro("A senha precisa ter pelo menos 8 caracteres.");
    if (form.id && form.senha && form.senha.length < 8) return setErro("A nova senha precisa ter pelo menos 8 caracteres.");
    setSalvando(true);
    try {
      const body: Record<string, unknown> = { nome: form.nome.trim(), cargo: form.cargo.trim(), permissoes: form.permissoes };
      if (!form.id) body.email = form.email.trim();
      if (form.senha) body.senha = form.senha;
      const res = await fetch(form.id ? `${API}/${form.id}` : API, {
        method: form.id ? "PATCH" : "POST", headers, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setErro(data.message || "Não foi possível salvar."); setSalvando(false); return; }
      setForm(null);
      await load();
    } catch {
      setErro("Não foi possível salvar.");
    }
    setSalvando(false);
  };

  const alternarAtivo = async (f: Funcionario) => {
    if (f.ativo && !confirm(`Desativar ${f.nome}? Ele não vai conseguir entrar no Admin.`)) return;
    try {
      await fetch(`${API}/${f.id}`, { method: "PATCH", headers, body: JSON.stringify({ ativo: !f.ativo }) });
      await load();
    } catch {}
  };

  const excluir = async (f: Funcionario) => {
    if (!confirm(`Excluir ${f.nome} permanentemente?`)) return;
    try {
      const res = await fetch(`${API}/${f.id}`, { method: "DELETE", headers });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        alert(data.message || "Não foi possível excluir.");
      }
      await load();
    } catch {}
  };

  const resumo = (p: Permissoes) => {
    const itens = AREAS_FUNCIONARIO.filter(a => p[a.key]).map(a => `${a.label}${p[a.key] === "ver" ? " (só ver)" : ""}`);
    return itens.length ? itens.join(", ") : "Nenhuma área liberada";
  };

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Funcionários</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Crie acessos ao Admin para sua equipe e escolha quais áreas cada um pode ver ou alterar.
          </p>
        </div>
        {!form && (
          <button
            onClick={() => { setErro(""); setForm({ ...FORM_VAZIO, permissoes: {} }); }}
            className="bg-primary text-primary-foreground px-5 py-2.5 rounded-lg text-sm font-semibold hover:bg-primary/90 transition-colors"
          >
            + Novo funcionário
          </button>
        )}
      </div>

      {form && (
        <div className="bg-card border border-border rounded-xl p-5 space-y-5">
          <h2 className="text-base font-semibold text-foreground">{form.id ? "Editar funcionário" : "Novo funcionário"}</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="text-xs font-medium text-muted-foreground">Nome</label>
              <input className={inputCls} value={form.nome} onChange={e => setForm({ ...form, nome: e.target.value })} />
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground">Função (ex.: Suporte, Financeiro)</label>
              <input className={inputCls} value={form.cargo} maxLength={60} onChange={e => setForm({ ...form, cargo: e.target.value })} />
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground">E-mail de login</label>
              <input className={`${inputCls} ${form.id ? "opacity-60" : ""}`} type="email" value={form.email} disabled={!!form.id}
                onChange={e => setForm({ ...form, email: e.target.value })} />
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground">{form.id ? "Nova senha (deixe vazio para manter)" : "Senha (mín. 8 caracteres)"}</label>
              <input className={inputCls} type="password" autoComplete="new-password" value={form.senha}
                onChange={e => setForm({ ...form, senha: e.target.value })} />
            </div>
          </div>

          <div>
            <p className="text-sm font-semibold text-foreground mb-2">Áreas liberadas</p>
            <div className="border border-border rounded-lg overflow-x-auto">
              <table className="w-full text-sm min-w-[480px]">
                <tbody>
                  {AREAS_FUNCIONARIO.map(a => (
                    <tr key={a.key} className="border-b border-border last:border-0">
                      <td className="px-4 py-2.5 text-foreground">{a.label}</td>
                      <td className="px-4 py-2.5">
                        <div className="flex justify-end gap-1">
                          {NIVEIS.map(n => {
                            const ativo = (form.permissoes[a.key] || "") === n.valor;
                            return (
                              <button key={n.valor || "nenhum"} type="button" onClick={() => setNivel(a.key, n.valor)}
                                className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors ${
                                  ativo ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:bg-muted/80"
                                }`}>
                                {n.label}
                              </button>
                            );
                          })}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              Repasses, Mercado Pago, Configurações, Módulos, Vídeos, Valores de Entrega, Viagens Compartilhadas, Excluir motorista e Funcionários ficam só com o Super Admin.
            </p>
          </div>

          {erro && <p className="text-sm text-destructive">{erro}</p>}
          <div className="flex gap-2 justify-end">
            <button onClick={() => setForm(null)} className="text-sm text-muted-foreground hover:text-foreground px-4 py-2.5 rounded-lg">
              Cancelar
            </button>
            <button onClick={salvar} disabled={salvando}
              className="bg-primary text-primary-foreground px-5 py-2.5 rounded-lg text-sm font-semibold disabled:opacity-50 hover:bg-primary/90 transition-colors">
              {salvando ? "Salvando..." : "Salvar"}
            </button>
          </div>
        </div>
      )}

      <div className="bg-card border border-border rounded-xl overflow-x-auto">
        {loading ? (
          <div className="flex items-center justify-center py-16 text-muted-foreground text-sm gap-2">
            <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
            Carregando...
          </div>
        ) : lista.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 gap-2">
            <span className="text-3xl">👥</span>
            <p className="text-muted-foreground text-sm">Nenhum funcionário cadastrado.</p>
          </div>
        ) : (
          <table className="w-full text-sm min-w-[640px]">
            <thead>
              <tr className="border-b border-border bg-muted/30">
                <th className="text-left px-5 py-3 font-semibold text-muted-foreground">Funcionário</th>
                <th className="text-left px-4 py-3 font-semibold text-muted-foreground">Áreas</th>
                <th className="text-center px-4 py-3 font-semibold text-muted-foreground w-28">Status</th>
                <th className="text-right px-5 py-3 font-semibold text-muted-foreground w-40">Ações</th>
              </tr>
            </thead>
            <tbody>
              {lista.map(f => (
                <tr key={f.id} className={`border-b border-border last:border-0 ${!f.ativo ? "opacity-50" : ""}`}>
                  <td className="px-5 py-3.5">
                    <p className="text-foreground font-medium">{f.nome}</p>
                    <p className="text-xs text-muted-foreground">{f.cargo || "Funcionário"} · {f.email}</p>
                  </td>
                  <td className="px-4 py-3.5 text-xs text-muted-foreground">{resumo(f.permissoes)}</td>
                  <td className="px-4 py-3.5 text-center">
                    <button onClick={() => alternarAtivo(f)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold transition-colors ${
                        f.ativo
                          ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-400"
                          : "bg-muted text-muted-foreground hover:bg-muted/80"
                      }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${f.ativo ? "bg-emerald-500" : "bg-muted-foreground"}`} />
                      {f.ativo ? "Ativo" : "Inativo"}
                    </button>
                  </td>
                  <td className="px-5 py-3.5">
                    <div className="flex items-center justify-end gap-2">
                      <button
                        onClick={() => { setErro(""); setForm({ id: f.id, nome: f.nome, email: f.email, cargo: f.cargo || "", senha: "", permissoes: { ...f.permissoes } }); }}
                        className="text-xs text-muted-foreground hover:text-foreground font-medium px-3 py-1.5 rounded-lg hover:bg-muted transition-colors">
                        Editar
                      </button>
                      <button onClick={() => excluir(f)}
                        className="text-xs text-destructive hover:text-destructive/80 font-medium px-3 py-1.5 rounded-lg hover:bg-destructive/10 transition-colors">
                        Excluir
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        O funcionário entra no mesmo endereço do Admin com o e-mail e a senha criados aqui. Desativar bloqueia o acesso na hora.
      </p>
    </div>
  );
}
