import { randomUUID } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

/** Igual ao maxDuration das rotas: uma trava órfã nunca dura mais que a própria função. */
const LOCK_TTL_MS = 60_000;
const POLL_MS = 500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Tenta assumir a trava de forma atômica: ou insere a linha, ou assume uma linha já expirada
 * com UPDATE condicional. O banco garante que só um processo recebe a linha de volta.
 */
async function tryAcquire(supabase: SupabaseClient, telefone: string, worker: string): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const contexto = { locked_by: worker, lock_expires_at: new Date(Date.now() + LOCK_TTL_MS).toISOString() };

  const { data: inserted, error: insErr } = await supabase
    .from('chat_sessions')
    .upsert({ telefone, contexto_atual: contexto }, { onConflict: 'telefone', ignoreDuplicates: true })
    .select('telefone');
  if (insErr) throw insErr;
  if (inserted?.length) return true;

  const { data: taken, error: updErr } = await supabase
    .from('chat_sessions')
    .update({ contexto_atual: contexto })
    .eq('telefone', telefone)
    .lt('contexto_atual->>lock_expires_at', nowIso)
    .select('telefone');
  if (updErr) throw updErr;
  return Boolean(taken?.length);
}

/**
 * Executa `fn` com exclusividade para `key` (linha `lock:<key>` em chat_sessions).
 * Se a trava não for liberada em `waitMs`, devolve executed: false sem executar.
 */
export async function withLock<T>(
  supabase: SupabaseClient,
  key: string,
  waitMs: number,
  fn: () => Promise<T>
): Promise<{ executed: true; result: T } | { executed: false }> {
  const telefone = `lock:${key}`.slice(0, 32);
  const worker = randomUUID();
  const deadline = Date.now() + waitMs;

  while (!(await tryAcquire(supabase, telefone, worker))) {
    if (Date.now() + POLL_MS > deadline) return { executed: false };
    await sleep(POLL_MS);
  }

  try {
    return { executed: true, result: await fn() };
  } finally {
    // Se a remoção falhar, a trava expira sozinha em LOCK_TTL_MS.
    await supabase.from('chat_sessions').delete().eq('telefone', telefone).eq('contexto_atual->>locked_by', worker);
  }
}
