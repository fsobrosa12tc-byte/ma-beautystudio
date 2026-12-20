import { NextRequest, NextResponse } from 'next/server';
import { ensureEvolutionWebhookConfigured } from '@/lib/evolution';
import { logError } from '@/lib/log-safe';
import { purgeRateLimits } from '@/lib/rate-limit';
import { verifyCronRequest } from '@/lib/request-auth';
import { getSupabaseServerClient } from '@/lib/supabase';
import { GET as runReminders } from '../reminders/route';
import { GET as runRetention } from '../retention/route';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Rotina das 10:00 (plano Hobby da Vercel: no máximo 2 crons, 1 execução/dia cada):
 * lembretes (REQ-09), retenção/reputação (REQ-10) e manutenção do próprio sistema.
 */
export async function GET(req: NextRequest) {
  const denied = verifyCronRequest(req);
  if (denied) return denied;

  const reminders = await runReminders(req);
  const retention = await runRetention(req);
  const webhookSynced = await ensureEvolutionWebhookConfigured();
  try {
    await purgeRateLimits(getSupabaseServerClient());
  } catch (error) {
    logError('[CRON] Falha na limpeza:', error);
  }

  const success = reminders.ok && retention.ok;
  return NextResponse.json(
    { success, webhookSynced, reminders: await reminders.json(), retention: await retention.json() },
    { status: success ? 200 : 500 }
  );
}
