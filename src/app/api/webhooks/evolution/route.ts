import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage, sendWhatsAppPresence, fetchAudioBase64 } from '@/lib/evolution';
import { transcribeAudioWithWhisper } from '@/lib/whisper';
import { processConciergeMessage } from '@/lib/concierge-agent';
import { verifyEvolutionWebhook } from '@/lib/request-auth';
import { claimWebhookMessageOnce, sleep, withDorothySequentialQueue } from '@/lib/dorothy-queue';

export const dynamic = 'force-dynamic';
// Gemini + Google Calendar + áudio + fila sequencial podem passar de 10s; sem isso a Vercel corta a função.
export const maxDuration = 60;

/** Calcula espera silenciosa de leitura entre 4.500 ms e 7.000 ms. */
function computeSilentReadingDelayMs(messageLength: number): number {
  const scaled = 4500 + Math.min(2000, messageLength * 18);
  const jitter = Math.floor(Math.random() * 501);
  return Math.min(7000, Math.max(4500, scaled + jitter));
}

/** Calcula delay proporcional para o envio na Evolution API entre 3.500 ms e 7.000 ms. */
function computeReplyTypingDelayMs(replyLength: number): number {
  const scaled = 3500 + Math.min(3000, replyLength * 14);
  const jitter = Math.floor(Math.random() * 501);
  return Math.min(7000, Math.max(3500, scaled + jitter));
}

function isIgnoredRemoteJid(remoteJid: string): boolean {
  if (!remoteJid) return true;
  if (remoteJid.endsWith('@g.us') || remoteJid.includes('@g.us')) return true;
  if (remoteJid === 'status@broadcast' || remoteJid.includes('@broadcast')) return true;
  if (remoteJid.includes('@newsletter') || remoteJid.includes('@lid')) return true;
  return false;
}

/**
 * Webhook blindado para Evolution API (Dorothy + Travas Estritas + Fila Global Sequencial)
 */
export async function POST(req: NextRequest) {
  // Só a Evolution API (com o segredo configurado) pode acionar o agente.
  const denied = verifyEvolutionWebhook(req);
  if (denied) return denied;

  try {
    const body = await req.json();

    // Valida se o payload pertence à instância oficial configurada (quando EVOLUTION_INSTANCE_NAME estiver definido)
    const configuredInstance = (process.env.EVOLUTION_INSTANCE_NAME || '').trim();
    if (configuredInstance && body?.instance !== configuredInstance) {
      return NextResponse.json(
        { error: 'Instância não autorizada' },
        { status: 403 }
      );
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

    // Deduplicação contra retries do webhook Evolution
    const isNewMessage = await claimWebhookMessageOnce(supabase, data.key.id, userPhone);
    if (!isNewMessage) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem duplicada ignorada' }, { status: 200 });
    }

    // 2. Verifica se a Dorothy está pausada (Human Handoff) para este contato
    const { data: initialSession } = await supabase
      .from('chat_sessions')
      .select('ia_pausada_ate')
      .eq('telefone', userPhone)
      .maybeSingle();

    if (initialSession?.ia_pausada_ate && new Date(initialSession.ia_pausada_ate) > new Date()) {
      return NextResponse.json(
        { ignored: true, reason: 'Dorothy temporariamente pausada para atendimento manual' },
        { status: 200 }
      );
    }

    // 3. Extração da mensagem do usuário (Texto ou Áudio via Groq Whisper-large-v3)
    let userText = '';
    const message = data.message;
    if (!message) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem vazia' }, { status: 200 });
    }

    if (message.conversation) {
      userText = message.conversation;
    } else if (message.extendedTextMessage?.text) {
      userText = message.extendedTextMessage.text;
    } else if (message.audioMessage) {
      const audioBuffer = await fetchAudioBase64(data.key.id);
      if (audioBuffer) {
        userText = await transcribeAudioWithWhisper(audioBuffer);
      }
    }

    userText = userText.trim();
    if (!userText) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem sem conteúdo textual/áudio legível' }, { status: 200 });
    }

    // 4. TRAVA 4: Fila Global Sequencial no Supabase (nunca responde 2 clientes em paralelo + cooldown de 10s)
    const queueResult = await withDorothySequentialQueue(supabase, userPhone, async () => {
      // Re-verifica Human Handoff e lê histórico mais recente após aguardar a fila
      const { data: session } = await supabase
        .from('chat_sessions')
        .select('ia_pausada_ate, historico_mensagens')
        .eq('telefone', userPhone)
        .maybeSingle();

      if (session?.ia_pausada_ate && new Date(session.ia_pausada_ate) > new Date()) {
        return { skipped: true as const, reason: 'Dorothy pausada durante fila' };
      }

      // TRAVA 3 (Parte 1): Espera silenciosa de leitura (4.500 ms a 7.000 ms) antes de "composing"
      const silentReadMs = computeSilentReadingDelayMs(userText.length);
      await sleep(silentReadMs);

      // Envia status "composing" (digitando...) antes de gerar e enviar a resposta
      await sendWhatsAppPresence(userPhone, 'composing', 5000);

      const historyList =
        (session?.historico_mensagens as Array<{ role: 'user' | 'assistant'; content: string }>) || [];
      const clientPushName = typeof data.pushName === 'string' ? data.pushName.trim() : undefined;

      // 5. Acionamento da Dorothy (Gemini 3.8 Flash + Fallback dinâmico + Tool Calling)
      const replyText = await processConciergeMessage({
        userPhone,
        userName: clientPushName,
        userMessage: userText,
        conversationHistory: historyList,
      });

      // 6. Atualização do histórico no Supabase
      const updatedHistory = [
        ...historyList,
        { role: 'user' as const, content: userText },
        { role: 'assistant' as const, content: replyText },
      ].slice(-16);

      await supabase
        .from('chat_sessions')
        .upsert(
          {
            telefone: userPhone,
            historico_mensagens: updatedHistory,
          },
          { onConflict: 'telefone' }
        );

      // TRAVA 3 (Parte 2): Delay proporcional (3.500 ms a 7.000 ms) no envio pela Evolution API
      const replyDelayMs = computeReplyTypingDelayMs(replyText.length);
      await sendWhatsAppMessage(userPhone, replyText, { delayMs: replyDelayMs });

      return { skipped: false as const };
    });

    if (!queueResult.executed) {
      return NextResponse.json({ ignored: true, reason: queueResult.reason }, { status: 200 });
    }
    if (queueResult.result.skipped) {
      return NextResponse.json({ ignored: true, reason: queueResult.result.reason }, { status: 200 });
    }

    return NextResponse.json({ success: true, replied: true }, { status: 200 });
  } catch (error: unknown) {
    console.error('Erro no processamento do webhook Evolution:', error);
    // Não devolve detalhes internos para quem chamou.
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
