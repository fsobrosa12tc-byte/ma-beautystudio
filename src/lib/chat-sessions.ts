import type { SupabaseClient } from '@supabase/supabase-js';
import { logError } from './log-safe';
import { normalizeText } from './services-catalog';
import { getPhoneSearchVariants } from './whatsapp-phone';

export interface StoredMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatSession {
  ia_pausada_ate: string | null;
  historico_mensagens: StoredMessage[] | null;
  contexto_atual: Record<string, unknown> | null;
}

const MAX_STORED_MESSAGES = 16;
const MAX_STORED_IDS = 30;

export async function loadSession(supabase: SupabaseClient, telefone: string): Promise<ChatSession | null> {
  const { data, error } = await supabase
    .from('chat_sessions')
    .select('ia_pausada_ate, historico_mensagens, contexto_atual')
    .eq('telefone', telefone)
    .maybeSingle();
  if (error) throw new Error(`Erro ao ler conversa: ${error.message}`);
  return data as ChatSession | null;
}

export function isPaused(session: ChatSession | null): boolean {
  return Boolean(session?.ia_pausada_ate && new Date(session.ia_pausada_ate) > new Date());
}

/**
 * Registra o id da mensagem. Deve ser chamada com a trava da conversa, para duas entregas do mesmo
 * webhook não passarem juntas. Devolve false quando a mensagem já foi atendida.
 */
export async function claimMessageId(
  supabase: SupabaseClient,
  telefone: string,
  session: ChatSession | null,
  messageId: string | undefined
): Promise<boolean> {
  if (!messageId) return true;
  const stored = session?.contexto_atual?.processed_message_ids;
  const ids: unknown[] = Array.isArray(stored) ? stored : [];
  if (ids.includes(messageId)) return false;
  const { error } = await supabase.from('chat_sessions').upsert(
    {
      telefone,
      contexto_atual: {
        ...(session?.contexto_atual || {}),
        processed_message_ids: [...ids, messageId].slice(-MAX_STORED_IDS),
      },
    },
    { onConflict: 'telefone' }
  );
  if (error) throw new Error(`Erro ao registrar mensagem: ${error.message}`);
  return true;
}

export async function appendHistory(
  supabase: SupabaseClient,
  telefone: string,
  session: ChatSession | null,
  messages: StoredMessage[]
): Promise<void> {
  const { error } = await supabase.from('chat_sessions').upsert(
    {
      telefone,
      historico_mensagens: [...(session?.historico_mensagens || []), ...messages].slice(-MAX_STORED_MESSAGES),
    },
    { onConflict: 'telefone' }
  );
  if (error) logError('[CHAT SESSION] Falha ao salvar histórico:', error);
}

/**
 * Guarda na conversa uma mensagem automática (lembrete, convite). Sem isso, quando a cliente
 * respondia "1" a Dorothy não sabia a que menu ela se referia.
 */
export async function recordOutgoingMessage(
  supabase: SupabaseClient,
  phone: string,
  text: string,
  jidPhone?: string
): Promise<void> {
  try {
    let telefone = jidPhone;
    if (!telefone) {
      const { candidates, canonical } = getPhoneSearchVariants(phone);
      const { data } = await supabase.from('chat_sessions').select('telefone').in('telefone', candidates).limit(1);
      telefone = (data?.[0]?.telefone as string | undefined) ?? canonical;
    }
    const session = await loadSession(supabase, telefone);
    await appendHistory(supabase, telefone, session, [{ role: 'assistant', content: text }]);
  } catch (error) {
    logError('[CHAT SESSION] Falha ao registrar mensagem automática:', error);
  }
}

export const INVITES_OFF_REPLY =
  'Combinado! Você não vai mais receber convites de manutenção nem pedidos de avaliação. 🌸\n\nOs lembretes dos horários que você marcar continuam chegando.';

/** A cliente pediu para não receber mais convites e avaliações? (promessa da Política de Privacidade) */
export function asksToStopInvites(text: string): boolean {
  const t = normalizeText(text);
  if (/^(parar|sair|descadastrar)$/.test(t) || /\bdescadastr/.test(t)) return true;
  return (
    /\b(nao (quero|desejo|gostaria de)|par(ar?|e|em) de|nao (me )?(envie|enviem|mande|mandem)|cancelar?( os)?)\b/.test(t) &&
    /\b(convites?|mensagens|avaliac(ao|oes)|propagandas?|promoc(ao|oes))\b/.test(t)
  );
}

export async function turnInvitesOff(
  supabase: SupabaseClient,
  telefone: string,
  session: ChatSession | null
): Promise<ChatSession | null> {
  const { error } = await supabase
    .from('chat_sessions')
    .upsert(
      { telefone, contexto_atual: { ...(session?.contexto_atual || {}), sem_convites: true } },
      { onConflict: 'telefone' }
    );
  if (error) throw new Error(`Erro ao registrar descadastro: ${error.message}`);
  return loadSession(supabase, telefone);
}

/** Se não der para consultar, lança erro: melhor não convidar do que contrariar o pedido. */
export async function hasInvitesOff(supabase: SupabaseClient, phone: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('chat_sessions')
    .select('contexto_atual')
    .in('telefone', getPhoneSearchVariants(phone).candidates);
  if (error) throw new Error(`Erro ao consultar descadastro: ${error.message}`);
  return (data || []).some((row) => (row.contexto_atual as Record<string, unknown> | null)?.sem_convites === true);
}

const normalizeWhitespace = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A mensagem "enviada por mim" é só o eco de um texto da própria Dorothy? */
export function isOwnEcho(session: ChatSession | null, text: string): boolean {
  const wanted = normalizeWhitespace(text);
  return Boolean(
    wanted &&
      session?.historico_mensagens?.some((m) => m.role === 'assistant' && normalizeWhitespace(m.content) === wanted)
  );
}
