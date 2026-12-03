import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import type { User } from '@supabase/supabase-js';

const ADMIN_FALLBACK_EMAIL = 'mabeatystudio@gmail.com';

/** E-mail único autorizado (fallback seguro no servidor). */
export function getAllowedAdminEmail(): string {
  return (process.env.ADMIN_ALLOWED_EMAIL || ADMIN_FALLBACK_EMAIL).trim().toLowerCase();
}

export function isAllowedAdminEmail(email?: string | null): boolean {
  return Boolean(email) && email!.trim().toLowerCase() === getAllowedAdminEmail();
}

/** Cliente Supabase Auth (sessão via cookies) para Server Components e Route Handlers. */
export async function createSupabaseAuthClient() {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '',
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (list: { name: string; value: string; options: CookieOptions }[]) => {
          try {
            list.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
          } catch {
            // Server Components não podem escrever cookies; o middleware já renova a sessão.
          }
        },
      },
    }
  );
}

/** Retorna o usuário somente se estiver autenticado E for o e-mail autorizado. */
export async function getAuthorizedAdmin(): Promise<User | null> {
  const supabase = await createSupabaseAuthClient();
  const { data } = await supabase.auth.getUser();
  const user = data.user;
  if (!user) return null;
  if (!isAllowedAdminEmail(user.email)) {
    await supabase.auth.signOut();
    return null;
  }
  return user;
}

/** Guarda de defesa em profundidade para rotas /api/admin/*. */
export async function requireAdminApi(): Promise<
  { ok: true; user: User } | { ok: false; response: NextResponse }
> {
  const supabase = await createSupabaseAuthClient();
  const { data } = await supabase.auth.getUser();
  const user = data.user;

  if (!user) {
    return { ok: false, response: NextResponse.json({ error: 'Não autenticado' }, { status: 401 }) };
  }
  if (!isAllowedAdminEmail(user.email)) {
    await supabase.auth.signOut();
    return { ok: false, response: NextResponse.json({ error: 'Acesso negado' }, { status: 403 }) };
  }
  return { ok: true, user };
}
