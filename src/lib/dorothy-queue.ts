import { randomUUID } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

// Lock POR CLIENTE (uma linha "__lock__:<telefone>" em chat_sessions). Cada cliente é atendida em
// fila: se ela mandar 2 mensagens seguidas, a 2ª espera a 1ª terminar e já enxerga o histórico atualizado.
const LOCK_PREFIX = '__lock__:';
const LOCK_TTL_MS = 30_000; // trava esquecida (função que caiu) expira sozinha em 30s
const MAX_WAIT_MS = 25_000; // espera máxima na fila (+ IA 15s + envio 8s < 60s da Vercel)
const POLL_MS = 400;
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
 * Lock por cliente, ATÔMICO: quem consegue dar INSERT na linha "__lock__:<telefone>" (chave primária)
 * é o dono da trava; os demais recebem erro 23505 (duplicado) e esperam. A versão anterior fazia
 * "ler e depois gravar", o que deixava duas execuções simultâneas passarem juntas.
 * Travas com mais de 30s são consideradas esquecidas e removidas.
 */
export async function withDorothySessionLock<T>(
  supabase: SupabaseClient,
  telefone: string,
  fn: () => Promise<T>
): Promise<{ executed: true; result: T } | { executed: false; reason: string }> {
  const lockKey = `${LOCK_PREFIX}${telefone}`;
  const workerId = randomUUID();
  const waitStart = Date.now();
  let acquired = false;

  while (Date.now() - waitStart < MAX_WAIT_MS) {
    const { error } = await supabase.from('chat_sessions').insert({
      telefone: lockKey,
      contexto_atual: {
        locked_by: workerId,
        lock_expires_at: new Date(Date.now() + LOCK_TTL_MS).toISOString(),
      } satisfies LockContext,
    });

    if (!error) {
      acquired = true;
      break;
    }

    if (error.code !== '23505') {
      // Erro inesperado no banco: não bloqueia o atendimento por causa da fila.
      console.error('[DOROTHY LOCK] erro inesperado ao criar trava:', error);
      break;
    }

    // Já existe uma trava: se estiver expirada, remove apenas aquela versão e tenta de novo.
    const { data: row } = await supabase
      .from('chat_sessions')
      .select('contexto_atual')
      .eq('telefone', lockKey)
      .maybeSingle();
    if (!row) continue; // foi liberada entre as duas chamadas

    const ctx = (row.contexto_atual as LockContext | null) || {};
    const expiresAtMs = ctx.lock_expires_at ? Date.parse(ctx.lock_expires_at) : 0;
    if (!ctx.locked_by || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      let del = supabase.from('chat_sessions').delete().eq('telefone', lockKey);
      if (ctx.lock_expires_at) del = del.eq('contexto_atual->>lock_expires_at', ctx.lock_expires_at);
      await del;
      continue;
    }

    await sleep(POLL_MS);
  }

  if (!acquired) {
    return {
      executed: false,
      reason: 'Fila ocupada: não foi possível obter a vez desta cliente dentro do tempo limite.',
    };
  }

  try {
    const result = await fn();
    return { executed: true, result };
  } finally {
    // Libera apenas a trava que é nossa.
    await supabase
      .from('chat_sessions')
      .delete()
      .eq('telefone', lockKey)
      .eq('contexto_atual->>locked_by', workerId);
  }
}
