import { NextRequest, NextResponse } from 'next/server';
import { finishPastBookings, sendMaintenanceInvites, sendReviewRequests } from '@/lib/daily-routines';
import { isWhatsAppConnected } from '@/lib/evolution';
import { logError } from '@/lib/log-safe';
import { verifyCronRequest } from '@/lib/request-auth';
import { getSupabaseServerClient } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** REQ-10: conclui atendimentos passados, pede avaliação e convida para manutenção. */
export async function GET(req: NextRequest) {
  const denied = verifyCronRequest(req);
  if (denied) return denied;

  try {
    const supabase = getSupabaseServerClient();
    const concluidos = await finishPastBookings(supabase);
    if (!(await isWhatsAppConnected())) {
      console.error('[CRON] WhatsApp desconectado: avaliações e convites não enviados.');
      return NextResponse.json({ success: false, concluidos, error: 'WhatsApp desconectado' }, { status: 503 });
    }
    const avaliacoes = await sendReviewRequests(supabase);
    const manutencoes = await sendMaintenanceInvites(supabase);
    return NextResponse.json({
      success: avaliacoes.falhas + manutencoes.falhas === 0,
      concluidos,
      avaliacoes,
      manutencoes,
    });
  } catch (error) {
    logError('[CRON] Erro na retenção:', error);
    return NextResponse.json({ success: false, error: 'Falha na retenção' }, { status: 500 });
  }
}
