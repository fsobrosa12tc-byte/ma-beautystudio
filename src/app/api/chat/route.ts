import { NextRequest, NextResponse } from 'next/server';
import { runDorothyWebTurn, type DorothyChatMessage } from '@/lib/dorothy-engine';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      messages?: unknown;
      clientPhone?: unknown;
      clientName?: unknown;
    };

    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      return NextResponse.json(
        { error: 'Envie ao menos uma mensagem para iniciar o atendimento.' },
        { status: 400 }
      );
    }

    const messages: DorothyChatMessage[] = body.messages
      .filter(
        (m): m is { role: 'user' | 'assistant'; content: string } =>
          Boolean(m) &&
          typeof m === 'object' &&
          ((m as { role?: unknown }).role === 'user' || (m as { role?: unknown }).role === 'assistant') &&
          typeof (m as { content?: unknown }).content === 'string'
      )
      .slice(-20);

    if (messages.length === 0) {
      return NextResponse.json({ error: 'Formato de mensagens inválido.' }, { status: 400 });
    }

    const clientPhone = typeof body.clientPhone === 'string' ? body.clientPhone : null;
    const clientName = typeof body.clientName === 'string' ? body.clientName : null;

    const result = await runDorothyWebTurn({
      messages,
      clientPhone,
      clientName,
    });

    return NextResponse.json({
      reply: result.reply,
      detectedClient: result.detectedClient,
    });
  } catch (error: unknown) {
    console.error('[WEB CHAT ERROR]', error);
    const message = error instanceof Error ? error.message : 'Não foi possível processar sua mensagem agora.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
