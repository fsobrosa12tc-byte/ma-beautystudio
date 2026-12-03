import { NextRequest, NextResponse } from 'next/server';
import { GET as runReminders } from '../reminders/route';
import { GET as runRetention } from '../retention/route';

/**
 * Rotina diária única (plano Hobby da Vercel: no máximo 2 crons, 1 execução/dia cada).
 * Executa em sequência: lembretes (REQ-09) e retenção/reputação (REQ-10).
 * A validação de CRON_SECRET é feita aqui e, novamente, em cada rota executada.
 */
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Acesso não autorizado' }, { status: 401 });
  }

  const reminders = await runReminders(req);
  const retention = await runRetention(req);

  return NextResponse.json({
    success: reminders.ok && retention.ok,
    reminders: await reminders.json(),
    retention: await retention.json(),
  });
}
