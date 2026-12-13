import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage, fetchAudioBase64 } from '@/lib/evolution';
import { transcribeAudioWithWhisper } from '@/lib/whisper';
import { processConciergeMessage } from '@/lib/concierge-agent';
import { verifyEvolutionWebhook } from '@/lib/request-auth';
import { claimMessageIdInSession, withDorothySessionLock } from '@/lib/dorothy-queue';
import { getPhoneSearchVariants } from '@/lib/dorothy-actions';
import { buildTemporalAnchor } from '@/lib/date-anchor';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Sem sleep no servidor: a "digitação" é simulada pela própria Evolution API (campo delay do sendText).
const EVOLUTION_REPLY_DELAY_MS = 1500;
const MESSAGE_ID_TTL_MS = 5 * 60 * 1000; // TTL de 5 minutos para deduplicação síncrona em memória

const globalForWebhookDedup = globalThis as unknown as {
  __dorothyProcessedMessageIds?: Set<string>;
};

const processedMessageIds: Set<string> =
  globalForWebhookDedup.__dorothyProcessedMessageIds ??
  (globalForWebhookDedup.__dorothyProcessedMessageIds = new Set<string>());

/**
 * Registra o message.key.id de forma 100% síncrona em memória (Set com TTL de 5 min).
 * Retorna false imediatamente se o ID já estiver em processamento ou já tiver sido processado,
 * eliminando race conditions entre webhooks duplicados/paralelos da Evolution API.
 */
function claimInMemoryMessageId(messageId: string): boolean {
  if (processedMessageIds.has(messageId)) {
    return false;
  }
  processedMessageIds.add(messageId);
  const timer = setTimeout(() => {
    processedMessageIds.delete(messageId);
  }, MESSAGE_ID_TTL_MS);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  return true;
}

function isIgnoredRemoteJid(remoteJid: string): boolean {
  if (!remoteJid) return true;
  if (remoteJid.endsWith('@g.us') || remoteJid.includes('@g.us')) return true;
  if (remoteJid === 'status@broadcast' || remoteJid.includes('@broadcast')) return true;
  if (remoteJid.includes('@newsletter') || remoteJid.includes('@lid')) return true;
  return false;
}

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

    const remoteJid: string = data.key.remoteJid || '';

    // TRAVA 1: Nunca responder grupos (@g.us), status@broadcast ou canais
    if (isIgnoredRemoteJid(remoteJid)) {
      return NextResponse.json(
        { ignored: true, reason: 'Mensagem de grupo, status ou broadcast ignorada' },
        { status: 200 }
      );
    }

    const userPhone = remoteJid.replace(/@s\.whatsapp\.net$/, '').replace(/\D/g, '');
    if (!userPhone || userPhone.length < 8) {
      return NextResponse.json({ ignored: true, reason: 'Identificador de telefone inválido' }, { status: 200 });
    }
    const phoneVariants = getPhoneSearchVariants(userPhone);

    const supabase = getSupabaseServerClient();

    // TRAVA DE HUMAN HANDOFF:
    // Se data.key.fromMe === true, a própria Maria Aparecida respondeu pelo celular -> pausa Dorothy por 60 min
    if (data.key.fromMe === true) {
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

    const rawMessageId = body?.data?.key?.id;
    const messageId: string | undefined =
      typeof rawMessageId === 'string' && rawMessageId.trim().length > 0 ? rawMessageId.trim() : undefined;

    // TRAVA 3 (Idempotência Síncrona em Memória - TTL 5 min): bloqueia duplicatas concorrentes antes de qualquer await
    if (messageId && !claimInMemoryMessageId(messageId)) {
      return NextResponse.json({ ok: true, duplicated: true, source: 'memory' }, { status: 200 });
    }

    // 2. Carrega sessão atual para checar Human Handoff e idempotência persistida no Supabase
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

    // Idempotência persistida no Supabase contra retentativas e múltiplas instâncias serverless na Vercel
    const isNewMessage = await claimMessageIdInSession(supabase, userPhone, messageId, initialSession);
    if (!isNewMessage) {
      return NextResponse.json({ ok: true, duplicated: true, source: 'supabase' }, { status: 200 });
    }

    // 3. Extração da mensagem do usuário (Texto ou Áudio via Groq Whisper-large-v3-turbo + fallback Gemini)
    let userText = '';
    const message = data.message;
    const isAudioMessage = Boolean(
      message?.audioMessage ||
        message?.pttMessage ||
        data?.messageType === 'audioMessage' ||
        data?.messageType === 'pttMessage'
    );

    if (!message && !isAudioMessage) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem vazia' }, { status: 200 });
    }

    if (message?.conversation) {
      userText = message.conversation;
    } else if (message?.extendedTextMessage?.text) {
      userText = message.extendedTextMessage.text;
    } else if (isAudioMessage) {
      const inlineBase64 =
        typeof body?.data?.message?.base64 === 'string'
          ? body.data.message.base64
          : typeof body?.data?.base64 === 'string'
            ? body.data.base64
            : '';

      let audioBuffer: Buffer | null = null;
      if (inlineBase64.trim()) {
        const cleanBase64 = inlineBase64.replace(/^data:[^;]+;base64,/i, '').trim();
        if (cleanBase64) {
          audioBuffer = Buffer.from(cleanBase64, 'base64');
        }
      }

      if (!audioBuffer) {
        audioBuffer = await fetchAudioBase64(data.key);
      }

      if (audioBuffer) {
        userText = await transcribeAudioWithWhisper(audioBuffer, 'audio.ogg');
      }

      if (!userText.trim()) {
        const fallbackAudioReply =
          'Olá! Não consegui ouvir o seu áudio direitinho por aqui. Pode escrever por mensagem o que você gostaria de agendar? 💕';
        await sendWhatsAppMessage(userPhone, fallbackAudioReply, { delayMs: EVOLUTION_REPLY_DELAY_MS });
        return NextResponse.json({ ok: true, audioFallback: true }, { status: 200 });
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
        return { skipped: true as const, reason: 'Dorothy pausada durante atendimento' };
      }

      const rawHistory =
        (session?.historico_mensagens as Array<{ role: 'user' | 'assistant'; content: string; messageId?: string }>) ||
        [];
      const historyList = rawHistory.map(({ role, content }) => ({ role, content }));
      const clientPushName = typeof data.pushName === 'string' ? data.pushName.trim() : undefined;

      // Âncora temporal exata em America/Sao_Paulo (data/hora atual + próximos 7 dias compactos)
      const temporalAnchor = buildTemporalAnchor();

      // 5. Acionamento da Dorothy (usa variações de 8, 12 e 13 dígitos na consulta de cliente/agendamentos)
      const replyText = await processConciergeMessage({
        userPhone: phoneVariants.digits,
        userName: clientPushName,
        userMessage: userText,
        conversationHistory: historyList,
        temporalAnchor,
      });

      // 6. Atualização do histórico preservando contexto_atual (processed_message_ids)
      const updatedHistory = [
        ...rawHistory,
        { role: 'user' as const, content: userText, ...(messageId ? { messageId } : {}) },
        { role: 'assistant' as const, content: replyText },
      ].slice(-16);

      // 7. Envio (delay de 1,8 s simulado pela Evolution API) em paralelo com a gravação do histórico
      await Promise.all([
        sendWhatsAppMessage(userPhone, replyText, { delayMs: EVOLUTION_REPLY_DELAY_MS }),
        supabase
          .from('chat_sessions')
          .upsert(
            {
              telefone: userPhone,
              historico_mensagens: updatedHistory,
              ...(session?.contexto_atual ? { contexto_atual: session.contexto_atual } : {}),
            },
            { onConflict: 'telefone' }
          ),
      ]);

      return { skipped: false as const, reason: '' };
    };

    // Lock auto-expirável (20 s). Se continuar ocupado após a espera curta (<= 3 s), a mensagem
    // é atendida mesmo assim, para nunca ficar sem resposta (o messageId já foi registrado).
    const lockResult = await withDorothySessionLock(supabase, userPhone, handleTurn);
    const turn = lockResult.executed ? lockResult.result : await handleTurn();

    if (turn.skipped) {
      return NextResponse.json({ ignored: true, reason: turn.reason }, { status: 200 });
    }

    return NextResponse.json({ success: true, replied: true }, { status: 200 });
  } catch (error: unknown) {
    console.error('Erro no processamento do webhook Evolution:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
