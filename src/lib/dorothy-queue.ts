import { randomUUID } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

const COOLDOWN_SECONDS = 10;
const COOLDOWN_MS = COOLDOWN_SECONDS * 1000;
const LEASE_SECONDS = 55;
const MAX_WAIT_MS = 45000;
const FALLBACK_LOCK_PHONE = '__dorothy_global_lock__';

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isMissingRpcError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const msg = error.message || '';
  return (
    error.code === '42883' ||
    error.code === 'PGRST202' ||
    /function .* does not exist|could not find the function/i.test(msg)
  );
}

/**
 * Deduplica retries do webhook da Evolution API usando dorothy_processed_messages (Migration 003).
 * Retorna true se a mensagem é nova e deve ser processada; false se já foi vista.
 */
export async function claimWebhookMessageOnce(
  supabase: SupabaseClient,
  messageId: string | undefined,
  telefone: string
): Promise<boolean> {
  if (!messageId) return true;

  const { error } = await supabase
    .from('dorothy_processed_messages')
    .insert({ message_id: messageId, telefone });

  if (!error) return true;
  if (error.code === '23505') return false; // Já processada anteriormente

  // Se a tabela ainda não existir antes da migration 003, não bloqueia o atendimento.
  if (error.code === '42P01' || error.code === 'PGRST205') {
    return true;
  }

  console.warn('Aviso ao verificar deduplicação de mensagem:', error.message);
  return true;
}

/**
 * Fallback leve usando chat_sessions caso a Migration 003 ainda não tenha sido aplicada.
 * Garante exclusão mútua e cooldown de 10s mesmo antes de rodar a SQL 003.
 */
async function runWithFallbackLock<T>(
  supabase: SupabaseClient,
  telefone: string,
  fn: () => Promise<T>
): Promise<{ executed: true; result: T } | { executed: false; reason: string }> {
  const workerId = randomUUID();
  const startedWait = Date.now();
  let acquired = false;

  while (Date.now() - startedWait < MAX_WAIT_MS) {
    const now = Date.now();
    const { data: row } = await supabase
      .from('chat_sessions')
      .select('ia_pausada_ate, contexto_atual, updated_at')
      .eq('telefone', FALLBACK_LOCK_PHONE)
      .maybeSingle();

    const ctx = (row?.contexto_atual as { lockedBy?: string; lastFinishedAt?: string } | null) || {};
    const lockedUntil = row?.ia_pausada_ate ? new Date(row.ia_pausada_ate).getTime() : 0;
    const lastFinished = ctx.lastFinishedAt ? new Date(ctx.lastFinishedAt).getTime() : 0;

    if (lockedUntil > now) {
      await sleep(Math.min(1200, Math.max(400, lockedUntil - now)));
      continue;
    }

    const cooldownLeft = lastFinished ? lastFinished + COOLDOWN_MS - now : 0;
    if (cooldownLeft > 0) {
      await sleep(Math.min(cooldownLeft + 50, 2000));
      continue;
    }

    const leaseIso = new Date(now + LEASE_SECONDS * 1000).toISOString();
    const nextCtx = {
      lockedBy: workerId,
      lastFinishedAt: ctx.lastFinishedAt || null,
      lastPhone: telefone,
    };

    if (!row) {
      const { error: insErr } = await supabase.from('chat_sessions').insert({
        telefone: FALLBACK_LOCK_PHONE,
        ia_pausada_ate: leaseIso,
        contexto_atual: nextCtx,
      });
      if (!insErr) {
        acquired = true;
        break;
      }
    } else {
      const query = supabase
        .from('chat_sessions')
        .update({ ia_pausada_ate: leaseIso, contexto_atual: nextCtx })
        .eq('telefone', FALLBACK_LOCK_PHONE);

      const { data: updated } = await (row.updated_at
        ? query.eq('updated_at', row.updated_at)
        : query
      ).select('telefone');

      if (updated && updated.length > 0) {
        acquired = true;
        break;
      }
    }

    await sleep(500);
  }

  if (!acquired) {
    return { executed: false, reason: 'Timeout aguardando fila sequencial da Dorothy.' };
  }

  try {
    const result = await fn();
    return { executed: true, result };
  } finally {
    const finishedIso = new Date().toISOString();
    await supabase
      .from('chat_sessions')
      .update({
        ia_pausada_ate: null,
        contexto_atual: {
          lockedBy: null,
          lastFinishedAt: finishedIso,
          lastPhone: telefone,
        },
      })
      .eq('telefone', FALLBACK_LOCK_PHONE);
  }
}

/**
 * Executa o processamento da Dorothy dentro da Fila Global Sequencial coordenada no Supabase:
 * - Nunca processa duas conversas em paralelo.
 * - Garante cooldown mínimo obrigatório de 10s entre o fim de uma resposta e o início da próxima.
 */
export async function withDorothySequentialQueue<T>(
  supabase: SupabaseClient,
  telefone: string,
  fn: () => Promise<T>
): Promise<{ executed: true; result: T } | { executed: false; reason: string }> {
  const workerId = randomUUID();
  const { data: ticketId, error: enqueueErr } = await supabase.rpc('enqueue_dorothy_turn', {
    p_telefone: telefone,
    p_ttl_seconds: 90,
  });

  if (isMissingRpcError(enqueueErr) || !ticketId) {
    if (enqueueErr) {
      console.warn('Migration 003 (fila RPC) ausente no Supabase; usando trava fallback em chat_sessions.');
    }
    return runWithFallbackLock(supabase, telefone, fn);
  }

  const startedWait = Date.now();
  let acquired = false;

  while (Date.now() - startedWait < MAX_WAIT_MS) {
    const { data, error } = await supabase.rpc('try_acquire_dorothy_turn', {
      p_ticket_id: ticketId,
      p_worker_id: workerId,
      p_cooldown_seconds: COOLDOWN_SECONDS,
      p_lease_seconds: LEASE_SECONDS,
    });

    if (error) {
      console.error('Erro ao consultar fila sequencial da Dorothy:', error.message);
      break;
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (row?.acquired) {
      acquired = true;
      break;
    }

    const waitMs = Math.min(Math.max(Number(row?.wait_ms) || 800, 300), 2000);
    await sleep(waitMs);
  }

  if (!acquired) {
    await supabase
      .from('dorothy_queue_tickets')
      .update({ status: 'expired' })
      .eq('id', ticketId);
    return { executed: false, reason: 'Timeout aguardando turno na fila sequencial da Dorothy.' };
  }

  try {
    const result = await fn();
    return { executed: true, result };
  } finally {
    const { error: releaseErr } = await supabase.rpc('release_dorothy_turn', {
      p_ticket_id: ticketId,
      p_worker_id: workerId,
      p_telefone: telefone,
    });
    if (releaseErr) {
      console.error('Erro ao liberar turno da fila da Dorothy:', releaseErr.message);
    }
  }
}
