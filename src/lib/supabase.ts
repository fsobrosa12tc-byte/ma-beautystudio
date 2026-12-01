import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder-url.supabase.co';
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'placeholder-anon-key';
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Cliente público para consultas de leitura anônima
export const supabasePublic = createClient(supabaseUrl, supabaseAnonKey);

// Cliente seguro Server-Side com Service Role (Ignora RLS nas Server Actions e Webhooks)
export const getSupabaseServerClient = () => {
  const serviceKey = supabaseServiceRoleKey || supabaseAnonKey;
  if (!serviceKey) {
    throw new Error('Supabase Service Role Key não configurada no ambiente.');
  }

  return createClient(supabaseUrl, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
};
