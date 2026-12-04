import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder-url.supabase.co';
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Cliente público para consultas de leitura anônima
export const supabasePublic = createClient(supabaseUrl, supabaseAnonKey);

// Cliente seguro Server-Side com Service Role (Ignora RLS nas Server Actions e Webhooks)
export const getSupabaseServerClient = () => {
  // Sem a Service Role Key as consultas falhariam em silêncio (RLS bloqueia a chave anon).
  // Melhor falhar alto e claro do que parecer que "não há agendamentos".
  if (!supabaseServiceRoleKey) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY não configurada no ambiente.');
  }

  return createClient(supabaseUrl, supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
};
