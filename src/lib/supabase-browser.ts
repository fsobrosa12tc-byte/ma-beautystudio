import { createBrowserClient } from '@supabase/ssr';

/** Cliente Supabase no navegador (apenas chave anon; usado somente para login/logout). */
export function createSupabaseBrowserClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''
  );
}
