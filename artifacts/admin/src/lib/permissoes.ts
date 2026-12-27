import type { AdminUser } from "./auth";

export type NivelAcesso = "ver" | "alterar";

/** Áreas que o Super Admin pode liberar para funcionários (mesmas chaves da API). */
export const AREAS_FUNCIONARIO: { key: string; label: string; paginas: string[] }[] = [
  { key: "dashboard", label: "Dashboard", paginas: ["/"] },
  { key: "usuarios", label: "Usuários (clientes)", paginas: ["/usuarios"] },
  { key: "parceiros", label: "Parceiros, E. Corporativas e Destaques", paginas: ["/empresas", "/empresas-corporativas", "/destaques"] },
  { key: "alimentacao", label: "Alimentação", paginas: ["/alimentos", "/pedidos", "/food-delivery", "/subcategorias-alimentacao", "/alimentos-docs"] },
  { key: "motoristas", label: "Motoristas e Corridas", paginas: ["/motoristas", "/corridas", "/agendamentos", "/categorias-corrida", "/motivos-cancelamento", "/motoristas-lideres", "/motoristas-docs"] },
  { key: "entregas", label: "Entregas", paginas: ["/entregadores", "/entregas", "/entregadores-docs"] },
  { key: "delivery", label: "Boy Delivery", paginas: ["/delivery", "/delivery-docs"] },
  { key: "ecommerce", label: "E-commerce", paginas: ["/ecommerce", "/ecommerce-empresas", "/ecommerce-pedidos", "/ecommerce-docs"] },
  { key: "tur", label: "Tur Viagens", paginas: ["/tur-viagens", "/tur-passagens", "/tur-viagens-docs"] },
  { key: "servicos", label: "Serviços", paginas: ["/servicos"] },
  { key: "afiliados", label: "Afiliados", paginas: ["/afiliados-admin"] },
  { key: "sos", label: "SOS GoTaxi", paginas: ["/sos"] },
  { key: "suporte", label: "Tickets de Suporte", paginas: ["/suporte"] },
  { key: "tracking", label: "Tracking", paginas: ["/tracking"] },
  { key: "push", label: "Push Notifications", paginas: ["/push"] },
];

export function ehSuperAdmin(user: AdminUser | null): boolean {
  return user?.papel === "admin";
}

/** O usuário logado pode abrir esta página do Admin? */
export function podeAcessar(user: AdminUser | null, path: string): boolean {
  if (!user) return false;
  if (ehSuperAdmin(user)) return true;
  const p = (path.split("?")[0].replace(/\/+$/, "") || "/");
  const perms = user.permissoes || {};
  return AREAS_FUNCIONARIO.some(a => !!perms[a.key] && a.paginas.some(pg => p === pg || (pg !== "/" && p.startsWith(pg + "/"))));
}

/** Primeira página liberada para o funcionário (para abrir depois do login). */
export function primeiraPagina(user: AdminUser | null): string | null {
  if (!user) return null;
  if (ehSuperAdmin(user)) return "/";
  const perms = user.permissoes || {};
  const area = AREAS_FUNCIONARIO.find(a => !!perms[a.key]);
  return area ? area.paginas[0] : null;
}
