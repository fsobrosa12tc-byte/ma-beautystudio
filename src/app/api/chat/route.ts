import { NextRequest, NextResponse } from 'next/server';
import { STUDIO_CONFIG } from '@/lib/constants';
import { runDorothyWebTurn, type DorothyChatMessage } from '@/lib/dorothy-engine';
import { logError } from '@/lib/log-safe';
import { consumeRateLimit, type RateRule } from '@/lib/rate-limit';
import { getSupabaseServerClient } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_BODY_CHARS = 40_000;
const MAX_USER_CHARS = 1_000;
const MAX_ASSISTANT_CHARS = 2_500;
const MAX_MESSAGES = 13;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const WHATSAPP_LINK = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}`;

function clientIp(req: NextRequest): string {
  return req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'desconhecido';
}

/** O chat só é usado pela própria página: chamadas vindas de outros sites são recusadas. */
function isSameOrigin(req: NextRequest): boolean {
  try {
    return new URL(req.headers.get('origin') || '').host === req.headers.get('host');
  } catch {
    return false;
  }
}

function parseMessages(raw: unknown): DorothyChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-MAX_MESSAGES).flatMap((m): DorothyChatMessage[] => {
    const { role, content } = (m ?? {}) as { role?: unknown; content?: unknown };
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || !content.trim()) return [];
    return [{ role, content: content.trim().slice(0, role === 'user' ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS) }];
  });
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: 'Origem não autorizada.' }, { status: 403 });

  let body: { messages?: unknown; clientPhone?: unknown };
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY_CHARS) return NextResponse.json({ error: 'Mensagem muito longa.' }, { status: 413 });
    body = JSON.parse(raw) ?? {};
  } catch {
    return NextResponse.json({ error: 'Formato inválido.' }, { status: 400 });
  }

  const messages = parseMessages(body.messages);
  if (messages.at(-1)?.role !== 'user') {
    return NextResponse.json({ error: 'Envie uma mensagem para conversar com a Dorothy.' }, { status: 400 });
  }

  try {
    const supabase = getSupabaseServerClient();
    const ip = clientIp(req);
    const consumeAll = async (rules: RateRule[]) => {
      for (const rule of rules) {
        if (!(await consumeRateLimit(supabase, rule))) return false;
      }
      return true;
    };

    const allowed = await consumeAll([
      { key: `chat:min:${ip}`, limit: 10, windowMs: MINUTE },
      { key: `chat:dia:${ip}`, limit: 120, windowMs: DAY },
      { key: 'chat:dia:todos', limit: 600, windowMs: DAY },
    ]);
    if (!allowed) {
      return NextResponse.json(
        { error: `Recebi muitas mensagens em pouco tempo 🙏 Aguarde um minutinho ou fale pelo WhatsApp: ${WHATSAPP_LINK}` },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }

    const result = await runDorothyWebTurn({
      messages,
      clientPhone: typeof body.clientPhone === 'string' ? body.clientPhone.slice(0, 20) : null,
      allowBooking: () =>
        consumeAll([
          { key: `reserva:dia:${ip}`, limit: 3, windowMs: DAY },
          { key: 'reserva:dia:todos', limit: 12, windowMs: DAY },
        ]),
    });
    return NextResponse.json(result);
  } catch (error) {
    logError('[WEB CHAT ERROR]', error);
    return NextResponse.json(
      { error: `Não consegui responder agora. Tente de novo em instantes ou fale pelo WhatsApp: ${WHATSAPP_LINK}` },
      { status: 500 }
    );
  }
}
