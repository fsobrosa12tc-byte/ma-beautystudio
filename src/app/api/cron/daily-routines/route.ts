import { NextRequest, NextResponse } from 'next/server';
import { verifyCronRequest } from '@/lib/request-auth';
import { GET as runReminders } from '../reminders/route';
import { GET as runRetention } from '../retention/route';

/**
 * Rotina diária única (plano Hobby da Vercel: no máximo 2 crons, 1 execução/dia cada).
 * Executa em sequência: lembretes (REQ-09) e retenção/reputação (REQ-10).
 * A validação de CRON_SECRET é feita aqui e, novamente, em cada rota executada.
 */
export async function GET(req: NextRequest) {
  const denied = verifyCronRequest(req);
    if (denied) return denied;

  const reminders = await runReminders(req);
  const retention = await runRetention(req);

  return NextResponse.json({
    success: reminders.ok && retention.ok,
    reminders: await reminders.json(),
    retention: await retention.json(),
  });
}
