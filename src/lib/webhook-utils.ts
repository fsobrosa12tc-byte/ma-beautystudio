/**
 * Utilitários puros (sem rede/banco) do webhook da Evolution API.
 * Ficam separados do route.ts para poderem ser testados isoladamente.
 */

export interface EvolutionKey {
  remoteJid?: string;
  remoteJidAlt?: string;
  fromMe?: boolean;
  id?: string;
  participant?: string;
}

// ---------------------------------------------------------------------------
// 1) Quem é o contato? (telefone real, inclusive quando o WhatsApp manda @lid)
// ---------------------------------------------------------------------------

export type ContactResolution =
  | { ok: true; phone: string; viaAlt: boolean }
  | { ok: false; reason: 'jid_ignorado' | 'lid_sem_telefone' | 'telefone_invalido' };

/** "5555999999999:12@s.whatsapp.net" -> "5555999999999" */
export function jidToPhone(jid: string): string {
  const user = jid.split('@')[0] || '';
  return user.split(':')[0].replace(/\D/g, '');
}

/**
 * Descobre o telefone do cliente.
 * - Grupos, status e canais são ignorados.
 * - Contatos "@lid" (identificador novo do WhatsApp) são resolvidos pelo campo `remoteJidAlt`,
 *   que a Evolution API envia com o número real. Antes, TODO contato @lid era descartado em silêncio.
 */
export function resolveContact(key: EvolutionKey | undefined | null): ContactResolution {
  const remote = key?.remoteJid || '';
  if (!remote) return { ok: false, reason: 'jid_ignorado' };
  if (remote.includes('@g.us') || remote.includes('@broadcast') || remote.includes('@newsletter')) {
    return { ok: false, reason: 'jid_ignorado' };
  }

  let jid = remote;
  let viaAlt = false;
  if (remote.includes('@lid')) {
    const alt = key?.remoteJidAlt || '';
    if (alt.includes('@s.whatsapp.net')) {
      jid = alt;
      viaAlt = true;
    } else {
      return { ok: false, reason: 'lid_sem_telefone' };
    }
  }

  const phone = jidToPhone(jid);
  if (phone.length < 8 || phone.length > 15) return { ok: false, reason: 'telefone_invalido' };
  return { ok: true, phone, viaAlt };
}

// ---------------------------------------------------------------------------
// 2) Texto da mensagem (inclui legenda de foto/vídeo e mensagens temporárias)
// ---------------------------------------------------------------------------

type AnyMessage = Record<string, any>;

function unwrapMessage(message: AnyMessage | undefined | null): AnyMessage {
  let current: AnyMessage = message || {};
  for (let i = 0; i < 4; i++) {
    const inner =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.documentWithCaptionMessage?.message;
    if (!inner) break;
    current = inner;
  }
  return current;
}

export function extractMessageContent(message: AnyMessage | undefined | null): { text: string; isAudio: boolean } {
  const m = unwrapMessage(message);
  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    '';
  return { text: typeof text === 'string' ? text.trim() : '', isAudio: Boolean(m.audioMessage) };
}

// ---------------------------------------------------------------------------
// 3) "Eco" do próprio bot x Maria Aparecida respondendo pelo celular
// ---------------------------------------------------------------------------
//
// A Evolution API reenvia no webhook (messages.upsert, fromMe: true) as mensagens que o PRÓPRIO
// bot enviou pela API. Sem distinguir isso, a Dorothy entendia a própria resposta como "a Maria
// assumiu a conversa" e se silenciava por 60 minutos logo depois de responder.
// Estratégia: (a) guardar o id de cada mensagem enviada pelo bot (identificação exata) e (b) abrir uma
// janela curta ("bot_echo_until") só para cobrir o eco que chega ANTES do id ser gravado:
//   - durante o envio: BOT_SEND_WINDOW_MS (cobre o delay de digitação + latência da Evolution);
//   - depois que o id foi gravado: encolhe para BOT_ECHO_GRACE_MS (uma mensagem real da Maria dentro
//     desses poucos segundos seria confundida com eco, o que é inviável para uma pessoa digitando).

export const BOT_SEND_WINDOW_MS = 20_000;
export const BOT_ECHO_GRACE_MS = 3_000;
export const MAX_BOT_SENT_IDS = 20;

export interface SessionContext {
  bot_echo_until?: string;
  bot_sent_ids?: string[];
  [key: string]: unknown;
}

export function isBotEcho(
  ctx: SessionContext | null | undefined,
  messageId: string | undefined,
  nowMs: number = Date.now()
): boolean {
  if (messageId && Array.isArray(ctx?.bot_sent_ids) && ctx.bot_sent_ids.includes(messageId)) return true;
  const until = ctx?.bot_echo_until ? Date.parse(ctx.bot_echo_until) : 0;
  return Number.isFinite(until) && until > nowMs;
}

export function withBotEchoWindow(
  ctx: SessionContext | null | undefined,
  nowMs: number = Date.now(),
  windowMs: number = BOT_SEND_WINDOW_MS
): SessionContext {
  return { ...(ctx || {}), bot_echo_until: new Date(nowMs + windowMs).toISOString() };
}

export function withBotSentId(ctx: SessionContext | null | undefined, messageId: string): SessionContext {
  const ids = Array.isArray(ctx?.bot_sent_ids) ? ctx.bot_sent_ids : [];
  return { ...(ctx || {}), bot_sent_ids: [...ids.filter((id) => id !== messageId), messageId].slice(-MAX_BOT_SENT_IDS) };
}
