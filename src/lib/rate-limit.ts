import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logError } from './log-safe';

/**
 * Limite de uso persistido em `chat_sessions` (linhas `rl:<hash>`), sem exigir migration.
 * O incremento é condicional ao valor lido, então chamadas paralelas não furam o limite.
 */
export const RATE_LIMIT_PREFIX = 'rl:';

export interface RateRule {
  key: string;
  limit: number;
  windowMs: number;
}

interface RateContext {
  count: string;
  reset_at: string;
}

const MAX_ATTEMPTS = 4;
const memory = new Map<string, { count: number; resetAt: number }>();

/** Guarda somente o hash: o IP ou telefone nunca é gravado. */
function rowKey(key: string): string {
  const salt = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return RATE_LIMIT_PREFIX + createHash('sha256').update(`${salt}|${key}`).digest('hex').slice(0, 28);
}

function consumeInMemory(rule: RateRule): boolean {
  const now = Date.now();
  if (memory.size > 5_000) memory.clear();
  const entry = memory.get(rule.key);
  if (!entry || entry.resetAt <= now) {
    memory.set(rule.key, { count: 1, resetAt: now + rule.windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= rule.limit;
}

async function consumePersisted(supabase: SupabaseClient, rule: RateRule): Promise<boolean> {
  const telefone = rowKey(rule.key);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const now = Date.now();
    const fresh: RateContext = { count: '1', reset_at: new Date(now + rule.windowMs).toISOString() };

    const { data, error } = await supabase
      .from('chat_sessions')
      .select('contexto_atual')
      .eq('telefone', telefone)
      .maybeSingle();
    if (error) throw error;

    if (!data) {
      const { data: inserted, error: insErr } = await supabase
        .from('chat_sessions')
        .upsert({ telefone, contexto_atual: fresh }, { onConflict: 'telefone', ignoreDuplicates: true })
        .select('telefone');
      if (insErr) throw insErr;
      if (inserted?.length) return true;
      continue;
    }

    const ctx = data.contexto_atual as RateContext;
    const expired = new Date(ctx.reset_at).getTime() <= now;
    if (!expired && Number(ctx.count) >= rule.limit) return false;

    const next = expired ? fresh : { count: String(Number(ctx.count) + 1), reset_at: ctx.reset_at };
    const { data: updated, error: updErr } = await supabase
      .from('chat_sessions')
      .update({ contexto_atual: next })
      .eq('telefone', telefone)
      .eq('contexto_atual->>count', ctx.count)
      .eq('contexto_atual->>reset_at', ctx.reset_at)
      .select('telefone');
    if (updErr) throw updErr;
    if (updated?.length) return true;
  }
  return false; // disputa intensa pela mesma chave: trata como excesso
}

/** Consome uma unidade. Retorna false quando o limite foi atingido. */
export async function consumeRateLimit(supabase: SupabaseClient, rule: RateRule): Promise<boolean> {
  if (!consumeInMemory(rule)) return false;
  try {
    return await consumePersisted(supabase, rule);
  } catch (error) {
    logError('[RATE LIMIT] Usando apenas o limite em memória:', error);
    return true;
  }
}

/** Remove contadores antigos (chamado pela rotina diária). */
export async function purgeRateLimits(supabase: SupabaseClient): Promise<void> {
  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const { error } = await supabase
    .from('chat_sessions')
    .delete()
    .like('telefone', `${RATE_LIMIT_PREFIX}%`)
    .lt('updated_at', cutoff);
  if (error) logError('[RATE LIMIT] Falha ao limpar contadores:', error);
}
