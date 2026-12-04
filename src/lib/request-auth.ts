import { createHash, timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';

/** Comparação em tempo constante (evita vazar o segredo por tempo de resposta). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Protege as rotas de cron. FALHA FECHADA: sem CRON_SECRET configurado, a rota é bloqueada
 * (antes, sem a variável a rota ficava aberta para qualquer pessoa na internet).
 * A Vercel envia automaticamente `Authorization: Bearer <CRON_SECRET>`.
 */
export function verifyCronRequest(req: NextRequest): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('CRON_SECRET não configurado: rota de cron bloqueada.');
    return NextResponse.json({ error: 'Cron não configurado' }, { status: 503 });
  }
  const header = req.headers.get('authorization') || '';
  if (!safeEqual(header, `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'Acesso não autorizado' }, { status: 401 });
  }
  return null;
}

/**
 * Protege o webhook da Evolution API quando EVOLUTION_WEBHOOK_SECRET está configurado.
 * Aceita o segredo nos headers `x-webhook-secret` ou `apikey`, ou na URL (`?secret=...`).
 * Quando EVOLUTION_WEBHOOK_SECRET não está definido, não bloqueia a requisição
 * (a validação de instância oficial continua ativa na rota do webhook).
 */
export function verifyEvolutionWebhook(req: NextRequest): NextResponse | null {
  const secret = (process.env.EVOLUTION_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return null;
  }
  const provided =
    req.headers.get('x-webhook-secret') ||
    req.headers.get('apikey') ||
    req.nextUrl.searchParams.get('secret') ||
    '';
  if (!safeEqual(provided.trim(), secret)) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  return null;
}
