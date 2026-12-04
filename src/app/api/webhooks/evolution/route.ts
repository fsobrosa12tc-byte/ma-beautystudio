import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage, fetchAudioBase64 } from '@/lib/evolution';
import { transcribeAudioWithWhisper } from '@/lib/whisper';
import { processConciergeMessage } from '@/lib/concierge-agent';
import { verifyEvolutionWebhook } from '@/lib/request-auth';

export const dynamic = 'force-dynamic';
// Gemini + Google Calendar + áudio podem passar de 10s; sem isso a Vercel corta a função no meio.
export const maxDuration = 60;

/**
 * Webhook blindado para Evolution API (REQ-04 & REQ-07)
 */
export async function POST(req: NextRequest) {
  // Só a Evolution API (com o segredo configurado) pode acionar o agente.
  const denied = verifyEvolutionWebhook(req);
  if (denied) return denied;

  try {
    const body = await req.json();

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

    // Ignora conversas em grupo (@g.us) e canais/broadcast (@broadcast)
    if (!remoteJid || remoteJid.includes('@g.us') || remoteJid.includes('@broadcast')) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem de grupo ou broadcast ignorada' }, { status: 200 });
    }

    const userPhone = remoteJid.replace(/@s\.whatsapp\.net$/, '').replace(/\D/g, '');
    const supabase = getSupabaseServerClient();

    // REQ-07: TRAVA DE HUMAN HANDOFF
    // Se data.key.fromMe === true, significa que a própria Maria Aparecida (Cida) enviou mensagem pelo celular
    if (data.key.fromMe === true) {
      const pauseUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 60 minutos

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
        { success: true, message: 'Human Handoff ativado: IA pausada por 60 minutos para este contato.' },
        { status: 200 }
      );
    }

    // 2. Verifica se a IA está pausada para este cliente
    const { data: session } = await supabase
      .from('chat_sessions')
      .select('ia_pausada_ate, historico_mensagens')
      .eq('telefone', userPhone)
      .maybeSingle();

    if (session?.ia_pausada_ate) {
      const pauseDate = new Date(session.ia_pausada_ate);
      if (pauseDate > new Date()) {
        // IA permanece pausada pelo período do Human Handoff
        return NextResponse.json(
          { ignored: true, reason: 'IA temporariamente pausada para atendimento manual' },
          { status: 200 }
        );
      }
    }

    // 3. Extração da mensagem do usuário (Suporte Multimodal: Texto ou Áudio)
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
      // Mensagem de áudio recebida -> baixa e transcreve com Groq Whisper-large-v3
      const audioBuffer = await fetchAudioBase64(data.key.id);
      if (audioBuffer) {
        userText = await transcribeAudioWithWhisper(audioBuffer);
      }
    }

    userText = userText.trim();
    if (!userText) {
      return NextResponse.json({ ignored: true, reason: 'Mensagem sem conteúdo textual/áudio legível' }, { status: 200 });
    }

    // 4. Histórico da conversa
    const historyList = (session?.historico_mensagens as Array<{ role: 'user' | 'assistant'; content: string }>) || [];
    const clientPushName = data.pushName || undefined;

    // 5. Acionamento do Concierge IA (Gemini 2.5 Flash + Tool Calling)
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
    ].slice(-16); // Preserva as últimas 16 mensagens

    await supabase
      .from('chat_sessions')
      .upsert(
        {
          telefone: userPhone,
          historico_mensagens: updatedHistory,
        },
        { onConflict: 'telefone' }
      );

    // 7. Envio da resposta ao cliente via Evolution API
    await sendWhatsAppMessage(userPhone, replyText);

    return NextResponse.json({ success: true, replied: true }, { status: 200 });
  } catch (error: any) {
    console.error('Erro no processamento do webhook Evolution:', error);
    // Não devolve detalhes internos (mensagem de erro) para quem chamou.
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
