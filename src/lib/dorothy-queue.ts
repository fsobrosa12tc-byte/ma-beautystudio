import { randomUUID } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

const LOCK_PHONE = '__dorothy_global_lock__';
const LOCK_TTL_MS = 20_000; // Qualquer trava com mais de 20s expira automaticamente
const MAX_WAIT_MS = 3_500;  // Nunca esperar em loop por mais de 4 segundos no total
const MAX_TRACKED_MESSAGE_IDS = 30;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface LockContext {
  locked_by?: string | null;
  lock_expires_at?: string | null;
  last_phone?: string | null;
}

interface SessionContext {
  processed_message_ids?: string[];
  [key: string]: unknown;
}

/**
 * Trava de idempotência por data.key.id na própria tabela chat_sessions
 * (sem depender de Migration 003). Retorna false se o messageId já foi recebido.
 */
export async function claimMessageIdInSession(
  supabase: SupabaseClient,
  telefone: string,
  messageId: string | undefined,
  existingSession?: { historico_mensagens?: unknown; contexto_atual?: unknown } | null
): Promise<boolean> {
  if (!messageId) return true;

  let sessionRow = existingSession;
  if (sessionRow === undefined) {
    const { data } = await supabase
      .from('chat_sessions')
      .select('historico_mensagens, contexto_atual')
      .eq('telefone', telefone)
      .maybeSingle();
    sessionRow = data;
  }

  const history = Array.isArray(sessionRow?.historico_mensagens)
    ? (sessionRow.historico_mensagens as Array<{ messageId?: string }>)
    : [];
  if (history.some((m) => m?.messageId === messageId)) {
    return false;
  }

  const ctx = (sessionRow?.contexto_atual as SessionContext | null) || {};
  const seenIds = Array.isArray(ctx.processed_message_ids) ? ctx.processed_message_ids : [];
  if (seenIds.includes(messageId)) {
    return false;
  }

  const updatedIds = [...seenIds, messageId].slice(-MAX_TRACKED_MESSAGE_IDS);
  await supabase.from('chat_sessions').upsert(
    {
      telefone,
      contexto_atual: { ...ctx, processed_message_ids: updatedIds },
    },
    { onConflict: 'telefone' }
  );

  return true;
}

/**
 * Lock global leve e auto-expirável na tabela chat_sessions:
 * - Travas com mais de 20s (lock_expires_at expirado) são assumidas imediatamente.
 * - Nunca espera mais de 3.5s (abaixo do teto de 4s) para nunca estourar os 60s da Vercel.
 */
export async function withDorothySessionLock<T>(
  supabase: SupabaseClient,
  telefone: string,
  fn: () => Promise<T>
): Promise<{ executed: true; result: T } | { executed: false; reason: string }> {
  const workerId = randomUUID();
  const waitStart = Date.now();
  let acquired = false;

  while (Date.now() - waitStart < MAX_WAIT_MS) {
    const now = Date.now();
    const { data: lockRow } = await supabase
      .from('chat_sessions')
      .select('contexto_atual')
      .eq('telefone', LOCK_PHONE)
      .maybeSingle();

    const ctx = (lockRow?.contexto_atual as LockContext | null) || {};
    const expiresAtMs = ctx.lock_expires_at ? new Date(ctx.lock_expires_at).getTime() : 0;
    const isLocked = Boolean(ctx.locked_by) && Number.isFinite(expiresAtMs) && expiresAtMs > now;

    if (isLocked) {
      const elapsed = Date.now() - waitStart;
      const remainingBudget = MAX_WAIT_MS - elapsed;
      if (remainingBudget <= 250) break;
      await sleep(Math.min(1500, remainingBudget));
      continue;
    }

    const nextContext: LockContext = {
      locked_by: workerId,
      lock_expires_at: new Date(now + LOCK_TTL_MS).toISOString(),
      last_phone: telefone,
    };

    const { data: saved } = await supabase
      .from('chat_sessions')
      .upsert(
        {
          telefone: LOCK_PHONE,
          ia_pausada_ate: null,
          contexto_atual: nextContext,
        },
        { onConflict: 'telefone' }
      )
      .select('contexto_atual')
      .maybeSingle();

    const savedCtx = (saved?.contexto_atual as LockContext | null) || {};
    if (savedCtx.locked_by === workerId) {
      acquired = true;
      break;
    }

    const remainingBudget = MAX_WAIT_MS - (Date.now() - waitStart);
    if (remainingBudget <= 250) break;
    await sleep(Math.min(1000, remainingBudget));
  }

  if (!acquired) {
    return {
      executed: false,
      reason: 'Lock ativo há menos de 20s; encerrando rápido para evitar timeout na Vercel.',
    };
  }

  try {
    const result = await fn();
    return { executed: true, result };
  } finally {
    const { data: current } = await supabase
      .from('chat_sessions')
      .select('contexto_atual')
      .eq('telefone', LOCK_PHONE)
      .maybeSingle();

    const currentCtx = (current?.contexto_atual as LockContext | null) || {};
    if (currentCtx.locked_by === workerId) {
      await supabase
        .from('chat_sessions')
        .update({
          ia_pausada_ate: null,
          contexto_atual: {
            locked_by: null,
            lock_expires_at: null,
            last_phone: telefone,
          },
        })
        .eq('telefone', LOCK_PHONE);
    }
  }
}
