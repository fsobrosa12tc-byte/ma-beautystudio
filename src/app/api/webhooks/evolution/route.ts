import { NextRequest, NextResponse } from 'next/server';
import {
  appendHistory,
  asksToStopInvites,
  claimMessageId,
  INVITES_OFF_REPLY,
  isOwnEcho,
  isPaused,
  loadSession,
  turnInvitesOff,
} from '@/lib/chat-sessions';
import { buildContingencyReply, processConciergeMessage } from '@/lib/concierge-agent';
import { withLock } from '@/lib/dorothy-queue';
import { decodeBase64Media, fetchAudioBase64, sendWhatsAppMessage } from '@/lib/evolution';
import { logError } from '@/lib/log-safe';
import { verifyEvolutionWebhook } from '@/lib/request-auth';
import { getSupabaseServerClient } from '@/lib/supabase';
import { transcribeAudioWithWhisper } from '@/lib/whisper';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const HANDOFF_MS = 60 * 60 * 1000;
const CONVERSATION_LOCK_WAIT_MS = 20_000;
const ECHO_RECHECK_MS = 3_000;
const AUDIO_FALLBACK_REPLY =
  'Olá! Não consegui ouvir o seu áudio direitinho por aqui. Pode escrever por mensagem o que você gostaria de agendar? 💕';
const BUSY_REPLY =
  'Ainda estou terminando de responder sua mensagem anterior 💕 Pode repetir esta última daqui a pouquinho?';

interface EvolutionMessageData {
  key?: {
    id?: string;
    fromMe?: boolean;
    remoteJid?: string;
    remoteJidAlt?: string;
    senderPn?: string;
  };
  pushName?: string;
  messageType?: string;
  base64?: string;
  message?: {
    conversation?: string;
    extendedTextMessage?: { text?: string };
    audioMessage?: unknown;
    pttMessage?: unknown;
    base64?: string;
  };
}

const ignored = (reason: string) => NextResponse.json({ ignored: true, reason }, { status: 200 });

/**
 * Telefone da conversa individual; vazio para grupos, status e canais.
 * Contas com privacidade de número chegam como `@lid`: o telefone real vem em remoteJidAlt/senderPn.
 */
function resolvePhone(key: NonNullable<EvolutionMessageData['key']>): string {
  const isDirect = key.remoteJid?.endsWith('@s.whatsapp.net') || key.remoteJid?.endsWith('@lid');
  const jid = [key.remoteJid, key.remoteJidAlt, key.senderPn].find((j) => j?.endsWith('@s.whatsapp.net'));
  // Em "5555...:12@s.whatsapp.net", o que vem depois de ":" é o aparelho, não o número.
  const digits = isDirect && jid ? jid.split('@')[0].split(':')[0].replace(/\D/g, '') : '';
  return digits.length >= 8 && digits.length <= 15 ? digits : '';
}

function messageText(data: EvolutionMessageData): string {
  return (data.message?.conversation || data.message?.extendedTextMessage?.text || '').trim();
}

function isAudio(data: EvolutionMessageData): boolean {
  return Boolean(
    data.message?.audioMessage ||
      data.message?.pttMessage ||
      data.messageType === 'audioMessage' ||
      data.messageType === 'pttMessage'
  );
}

async function transcribe(data: EvolutionMessageData): Promise<string> {
  const audio = decodeBase64Media(data.message?.base64 || data.base64) ?? (await fetchAudioBase64({ ...data.key }));
  return audio ? (await transcribeAudioWithWhisper(audio, 'audio.ogg')).trim() : '';
}

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  const denied = verifyEvolutionWebhook(req);
  if (denied) return denied;

  let body: { event?: string; instance?: string; data?: EvolutionMessageData };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'JSON inválido' }, { status: 400 });
  }

  const configuredInstance = (process.env.EVOLUTION_INSTANCE_NAME || '').trim();
  if (configuredInstance && body?.instance !== configuredInstance) {
    return NextResponse.json({ error: 'Instância não autorizada' }, { status: 403 });
  }
  if (body?.event !== 'messages.upsert' && body?.event !== 'MESSAGES_UPSERT') return ignored('Evento não monitorado');

  const data = body.data;
  if (!data?.key) return ignored('Payload sem dados de mensagem');
  const { key } = data;

  const phone = resolvePhone(key);
  if (!phone) return ignored('Grupo, status, canal ou remetente sem telefone');

  try {
    const supabase = getSupabaseServerClient();

    // A Maria Aparecida respondeu pelo celular: pausa a Dorothy por 60 min neste contato.
    if (key.fromMe === true) {
      const text = messageText(data);
      if (text) {
        if (isOwnEcho(await loadSession(supabase, phone), text)) return ignored('Eco da própria Dorothy');
        // O eco de um lembrete pode chegar antes de ele ser gravado no histórico.
        await new Promise((resolve) => setTimeout(resolve, ECHO_RECHECK_MS));
        if (isOwnEcho(await loadSession(supabase, phone), text)) return ignored('Eco da própria Dorothy');
      }
      const { error } = await supabase
        .from('chat_sessions')
        .upsert(
          { telefone: phone, ia_pausada_ate: new Date(Date.now() + HANDOFF_MS).toISOString() },
          { onConflict: 'telefone' }
        );
      if (error) throw new Error(`Erro ao pausar atendimento: ${error.message}`);
      return NextResponse.json({ success: true, handoff: true });
    }
    if (key.fromMe !== false) return ignored('Origem da mensagem não informada');

    const audio = isAudio(data);
    if (!audio && !messageText(data)) return ignored('Mensagem sem texto ou áudio');

    const reply = (text: string) => sendWhatsAppMessage(phone, text, { delayMs: 1_500 });

    // Uma mensagem por vez em cada conversa: evita respostas cruzadas e gravações em dobro.
    const turn = await withLock(supabase, phone, CONVERSATION_LOCK_WAIT_MS, async () => {
      let session = await loadSession(supabase, phone);
      // O descadastro vale mesmo com a Dorothy pausada.
      const stopInvites = !audio && asksToStopInvites(messageText(data));
      if (stopInvites) session = await turnInvitesOff(supabase, phone, session);
      if (isPaused(session)) return 'pausada';
      if (!(await claimMessageId(supabase, phone, session, key.id?.trim() || undefined))) return 'duplicada';

      const userText = audio ? await transcribe(data) : messageText(data);
      let replyText: string;
      if (!userText) {
        replyText = AUDIO_FALLBACK_REPLY;
      } else if (stopInvites) {
        replyText = INVITES_OFF_REPLY;
      } else {
        try {
          replyText = await processConciergeMessage({
            identity: { phone, verified: true },
            userName: data.pushName,
            userMessage: userText,
            conversationHistory: (session?.historico_mensagens || []).map(({ role, content }) => ({ role, content })),
            startedAt,
          });
        } catch (error) {
          // A cliente nunca fica sem resposta, e a Evolution não reenvia a mesma mensagem em loop.
          logError('[WEBHOOK] Falha ao processar mensagem:', error);
          replyText = buildContingencyReply({ phone, verified: true });
        }
      }

      await appendHistory(supabase, phone, session, [
        { role: 'user', content: userText || '[áudio não compreendido]' },
        { role: 'assistant', content: replyText },
      ]);
      const sent = await reply(replyText);
      return sent.success ? 'respondida' : 'falha-no-envio';
    });

    if (!turn.executed) {
      await reply(BUSY_REPLY);
      return NextResponse.json({ success: true, status: 'conversa-ocupada' });
    }
    return NextResponse.json({ success: true, status: turn.result });
  } catch (error) {
    logError('[WEBHOOK] Erro inesperado:', error);
    if (key.fromMe === false) {
      await sendWhatsAppMessage(phone, buildContingencyReply({ phone, verified: true }));
    }
    return NextResponse.json({ success: false }, { status: 200 });
  }
}
