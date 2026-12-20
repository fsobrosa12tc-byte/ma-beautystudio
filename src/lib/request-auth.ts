import { createHash, createHmac, timingSafeEqual } from 'crypto';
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
 * Segredo do webhook. Usa EVOLUTION_WEBHOOK_SECRET ou, na falta dele, um valor derivado da chave da
 * Evolution, para o webhook nunca ficar aberto por esquecimento de uma variável.
 */
export function getEvolutionWebhookSecret(): string {
  const configured = (process.env.EVOLUTION_WEBHOOK_SECRET || '').trim();
  if (configured) return configured;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  return apiKey ? createHmac('sha256', apiKey).update('ma-studio-webhook-v1').digest('hex').slice(0, 40) : '';
}

/** Só aceita chamadas com o segredo (header `x-webhook-secret` ou `?secret=` na URL). Falha fechada. */
export function verifyEvolutionWebhook(req: NextRequest): NextResponse | null {
  const secret = getEvolutionWebhookSecret();
  if (!secret) return NextResponse.json({ error: 'Webhook não configurado' }, { status: 503 });
  const provided = req.headers.get('x-webhook-secret') || req.nextUrl.searchParams.get('secret') || '';
  if (!safeEqual(provided.trim(), secret)) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  return null;
}
