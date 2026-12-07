import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage, fetchAudioBase64 } from '@/lib/evolution';
import { transcribeAudioWithWhisper } from '@/lib/whisper';
import { processConciergeMessage } from '@/lib/concierge-agent';
import { verifyEvolutionWebhook } from '@/lib/request-auth';
import { claimMessageIdInSession, withDorothySessionLock } from '@/lib/dorothy-queue';
import {
  BOT_ECHO_GRACE_MS,
  extractMessageContent,
  isBotEcho,
  resolveContact,
  withBotEchoWindow,
  withBotSentId,
  type SessionContext,
} from '@/lib/webhook-utils';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Sem sleep no servidor: a "digitação" é simulada pela própria Evolution API (campo delay do sendText).
const EVOLUTION_REPLY_DELAY_MS = 1800;

/**
 * Webhook blindado para Evolution API (Dorothy + Idempotência + Lock Auto-Expirável 20s)
 */
export async function POST(req: NextRequest) {
  // Valida segredo apenas se EVOLUTION_WEBHOOK_SECRET estiver configurado
  const denied = verifyEvolutionWebhook(req);
  if (denied) return denied;

  try {
    const body = await req.json();

    // Valida se o payload pertence à instância oficial configurada
    const configuredInstance = (process.env.EVOLUTION_INSTANCE_NAME || '').trim();
    if (configuredInstance && body?.instance !== configuredInstance) {
      return NextResponse.json({ error: 'Instância não autorizada' }, { status: 403 });
    }

    // 1. Filtragem de tipo de evento: só nos interessa mensagens recebidas/atualizadas
    const event = body?.event;
    if (event !== 'messages.upsert' && event !== 'MESSAGES_UPSERT') {
      return NextResponse.json({ ignored: true, reason: 'Evento não monitorado' }, { status: 200 });
    }

    const data = body?.data;
    if (!data || !data.key) {
      return NextResponse.json({ ignored: true, reason: 'Payload sem dados de mensagem' }, { status: 200 });
    }

    // TRAVA 1: nunca responder grupos, status ou canais; resolve contatos @lid pelo telefone real
    const contact = resolveContact(data.key);
    if (!contact.ok) {
      if (contact.reason === 'lid_sem_telefone') {
        // Antes isto era descartado em silêncio. Agora fica visível nos logs da Vercel.
        console.warn(
          '[WEBHOOK] Contato @lid sem número real (remoteJidAlt ausente). Atualize a Evolution API para uma versão com suporte a LID. remoteJid:',
          data.key.remoteJid
        );
      }
      return NextResponse.json({ ignored: true, reason: `Contato não atendido (${contact.reason})` }, { status: 200 });
    }
    const userPhone = contact.phone;
    const messageId: string | undefined = typeof data.key.id === 'string' ? data.key.id : undefined;

    const supabase = getSupabaseServerClient();

    // TRAVA DE HUMAN HANDOFF:
    // Se data.key.fromMe === true, a própria Maria Aparecida respondeu pelo celular -> pausa Dorothy por 60 min
    if (data.key.fromMe === true) {
      // A Evolution API também devolve aqui as mensagens que o PRÓPRIO bot enviou pela API.
      // Só pausamos quando for realmente a Maria digitando pelo celular/WhatsApp Web.
      const { data: echoSession } = await supabase
        .from('chat_sessions')
        .select('contexto_atual')
        .eq('telefone', userPhone)
        .maybeSingle();
      if (isBotEcho(echoSession?.contexto_atual as SessionContext | null, messageId)) {
        return NextResponse.json({ ignored: true, reason: 'Eco de mensagem enviada pelo próprio bot' }, { status: 200 });
      }

      const pauseUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();

      await supabase
        .from('chat_sessions')
        .upsert(
          {
            telefone: userPhone,
            ia_pausada_ate: pauseUntil,
          },
          { onConflict: 'telefone' }
        );

      return NextResponse.json(
        { success: true, message: 'Human Handoff ativado: Dorothy pausada por 60 minutos para este contato.' },
        { status: 200 }
      );
    }

    // TRAVA 2: 100% receptiva — Dorothy só responde mensagens recebidas de clientes (fromMe: false)
    if (data.key.fromMe !== false) {
      return NextResponse.json(
        { ignored: true, reason: 'Apenas mensagens recebidas (fromMe: false) são respondidas pela Dorothy' },
        { status: 200 }
      );
    }

    // 2. Carrega sessão atual para checar Human Handoff e idempotência por message.key.id
    const { data: initialSession } = await supabase
      .from('chat_sessions')
      .select('ia_pausada_ate, historico_mensagens, contexto_atual')
      .eq('telefone', userPhone)
      .maybeSingle();

    if (initialSession?.ia_pausada_ate && new Date(initialSession.ia_pausada_ate) > new Date()) {
      return NextResponse.json(
        { ignored: true, reason: 'Dorothy temporariamente pausada para atendimento manual' },
        { status: 200 }
      );
    }

    // Idempotência contra retentativas da Evolution API
    const isNewMessage = await claimMessageIdInSession(supabase, userPhone, messageId, initialSession);
    if (!isNewMessage) {
      return NextResponse.json({ duplicated: true }, { status: 200 });
    }

    // 3. Extração da mensagem do usuário (Texto ou Áudio via Groq Whisper-large-v3)
    let userText = '';
    const message = data.message;
    if (!message) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem vazia' }, { status: 200 });
    }

    const content = extractMessageContent(message);
    userText = content.text;
    if (!userText && content.isAudio) {
      const audioBuffer = await fetchAudioBase64(data.key.id);
      if (audioBuffer) {
        userText = await transcribeAudioWithWhisper(audioBuffer);
      }
    }

    userText = userText.trim();
    if (!userText) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem sem conteúdo textual/áudio legível' }, { status: 200 });
    }

    // 4. Atendimento: sem esperas artificiais antes da IA (resposta em ~3 a 5 s)
    const handleTurn = async () => {
      const { data: session } = await supabase
        .from('chat_sessions')
        .select('ia_pausada_ate, historico_mensagens, contexto_atual')
        .eq('telefone', userPhone)
        .maybeSingle();

      if (session?.ia_pausada_ate && new Date(session.ia_pausada_ate) > new Date()) {
        return { skipped: true as const, sendFailed: false as const, reason: 'Dorothy pausada durante atendimento' };
      }

      const rawHistory =
        (session?.historico_mensagens as Array<{ role: 'user' | 'assistant'; content: string; messageId?: string }>) ||
        [];
      const historyList = rawHistory.map(({ role, content }) => ({ role, content }));
      const clientPushName = typeof data.pushName === 'string' ? data.pushName.trim() : undefined;

      // 5. Acionamento da Dorothy (Gemini principal -> Gemini secundário -> Groq Cloud, timeout 15s)
      const replyText = await processConciergeMessage({
        userPhone,
        userName: clientPushName,
        userMessage: userText,
        conversationHistory: historyList,
      });

      // 6. Atualização do histórico preservando contexto_atual (processed_message_ids)
      const updatedHistory = [
        ...rawHistory,
        { role: 'user' as const, content: userText, ...(messageId ? { messageId } : {}) },
        { role: 'assistant' as const, content: replyText },
      ].slice(-16);

      // Relê o contexto agora: durante os segundos da IA, outra mensagem pode ter registrado seu id de idempotência.
      const { data: freshCtx } = await supabase
        .from('chat_sessions')
        .select('contexto_atual')
        .eq('telefone', userPhone)
        .maybeSingle();

      // 7. Envio (delay simulado pela Evolution API) em paralelo com a gravação do histórico.
      //    Abre a "janela de eco" ANTES do envio para o webhook ignorar o retorno da própria resposta.
      const [sendResult] = await Promise.all([
        sendWhatsAppMessage(userPhone, replyText, { delayMs: EVOLUTION_REPLY_DELAY_MS }),
        supabase
          .from('chat_sessions')
          .upsert(
            {
              telefone: userPhone,
              historico_mensagens: updatedHistory,
              contexto_atual: withBotEchoWindow((freshCtx?.contexto_atual ?? session?.contexto_atual) as SessionContext | null),
            },
            { onConflict: 'telefone' }
          ),
      ]);

      if (!sendResult.success) {
        // Antes a falha de envio era ignorada e a cliente ficava sem resposta sem ninguém saber.
        console.error('[WEBHOOK] Falha ao enviar resposta pelo WhatsApp:', userPhone.slice(-4), sendResult.error);
        return { skipped: false as const, sendFailed: true as const, reason: 'send_failed' };
      }

      // Guarda o id da mensagem enviada: é assim que o eco (fromMe) é reconhecido como "do bot".
      const sentId: string | undefined = sendResult.data?.key?.id;
      if (sentId) {
        const { data: latest } = await supabase
          .from('chat_sessions')
          .select('contexto_atual')
          .eq('telefone', userPhone)
          .maybeSingle();
        await supabase
          .from('chat_sessions')
          .update({
            // id exato registrado: a janela de segurança encolhe para poucos segundos
            contexto_atual: withBotEchoWindow(
              withBotSentId(latest?.contexto_atual as SessionContext | null, sentId),
              Date.now(),
              BOT_ECHO_GRACE_MS
            ),
          })
          .eq('telefone', userPhone);
      }

      return { skipped: false as const, sendFailed: false as const, reason: '' };
    };

    // Fila por cliente (lock atômico, expira em 30 s): mensagens seguidas da mesma cliente são atendidas
    // uma de cada vez. Se a fila não liberar em 25 s, atende mesmo assim para nunca deixar sem resposta.
    const lockResult = await withDorothySessionLock(supabase, userPhone, handleTurn);
    const turn = lockResult.executed ? lockResult.result : await handleTurn();

    if (turn.skipped) {
      return NextResponse.json({ ignored: true, reason: turn.reason }, { status: 200 });
    }
    if (turn.sendFailed) {
      return NextResponse.json({ success: false, replied: false, reason: 'Falha ao enviar pelo WhatsApp' }, { status: 200 });
    }

    return NextResponse.json({ success: true, replied: true }, { status: 200 });
  } catch (error: unknown) {
    console.error('Erro no processamento do webhook Evolution:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
