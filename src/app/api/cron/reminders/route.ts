import { NextRequest, NextResponse } from 'next/server';
import { sendTodayReminders, sendTomorrowReminders } from '@/lib/daily-routines';
import { isWhatsAppConnected } from '@/lib/evolution';
import { logError } from '@/lib/log-safe';
import { verifyCronRequest } from '@/lib/request-auth';
import { getSupabaseServerClient } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** REQ-09: lembretes de amanhã e de hoje. As marcas no banco impedem reenvio. */
export async function GET(req: NextRequest) {
  const denied = verifyCronRequest(req);
  if (denied) return denied;

  try {
    if (!(await isWhatsAppConnected())) {
      console.error('[CRON] WhatsApp desconectado: lembretes não enviados.');
      return NextResponse.json({ success: false, error: 'WhatsApp desconectado' }, { status: 503 });
    }
    const supabase = getSupabaseServerClient();
    const hoje = await sendTodayReminders(supabase, { onlyMorning: false });
    const amanha = await sendTomorrowReminders(supabase);
    return NextResponse.json({ success: hoje.falhas + amanha.falhas === 0, hoje, amanha });
  } catch (error) {
    logError('[CRON] Erro nos lembretes:', error);
    return NextResponse.json({ success: false, error: 'Falha nos lembretes' }, { status: 500 });
  }
}
