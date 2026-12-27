import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// Em desenvolvimento o proxy do Vite já entrega /api da API local.
const UPLOADS_ORIGIN = import.meta.env.DEV ? "" : "https://gotaxi.com.br"

/** Arquivos enviados ficam na API; o domínio do admin não os entrega. */
export function uploadUrl(path?: string | null): string | null {
  if (!path) return null
  if (/^https?:\/\//.test(path)) return path
  let p = path.startsWith("/") ? path : `/${path}`
  if (p.startsWith("/uploads/")) p = `/api${p}`
  return `${UPLOADS_ORIGIN}${p}`
}
