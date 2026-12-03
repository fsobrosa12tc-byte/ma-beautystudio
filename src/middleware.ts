import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

const ADMIN_FALLBACK_EMAIL = 'mabeatystudio@gmail.com';

function allowedEmail(): string {
  return (process.env.ADMIN_ALLOWED_EMAIL || ADMIN_FALLBACK_EMAIL).trim().toLowerCase();
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isApi = pathname.startsWith('/api/admin');
  const isLogin = pathname === '/admin/login';

  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '',
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (list: { name: string; value: string; options: CookieOptions }[]) => {
          list.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    }
  );

  const { data } = await supabase.auth.getUser();
  const user = data.user;

  const deny = (status: 401 | 403) => {
    let denied: NextResponse;
    if (isApi) {
      denied = NextResponse.json(
        { error: status === 403 ? 'Acesso negado' : 'Não autenticado' },
        { status }
      );
    } else {
      const url = request.nextUrl.clone();
      url.pathname = '/admin/login';
      url.search = status === 403 ? '?error=403' : '';
      denied = NextResponse.redirect(url);
    }
    // Preserva cookies atualizados (ex.: sessão encerrada pelo signOut)
    response.cookies.getAll().forEach((c) => denied.cookies.set(c));
    return denied;
  };

  // Usuário autenticado com e-mail NÃO autorizado: encerra a sessão imediatamente.
  if (user && user.email?.trim().toLowerCase() !== allowedEmail()) {
    await supabase.auth.signOut();
    if (isLogin) {
      const url = request.nextUrl.clone();
      url.search = '?error=403';
      const redirect = NextResponse.redirect(url);
      response.cookies.getAll().forEach((c) => redirect.cookies.set(c));
      return redirect;
    }
    return deny(403);
  }

  if (isLogin) return response;

  if (!user) return deny(401);

  return response;
}

export const config = {
  matcher: ['/admin/:path*', '/api/admin/:path*'],
};
