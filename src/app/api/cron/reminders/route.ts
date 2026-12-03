import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/evolution';
import { STUDIO_CONFIG } from '@/lib/constants';
import { format, addDays, startOfDay, endOfDay } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

/**
 * REQ-09: Lembretes anti-falta (compatível com plano Hobby da Vercel: 1 execução/dia).
 * - Lembrete "24h": todos os atendimentos confirmados de AMANHÃ (dia inteiro).
 * - Lembrete "do dia" (flag lembrete_2h_enviado): atendimentos de HOJE ainda por vir.
 * Idempotente: as flags no Supabase impedem reenvio.
 */
export async function GET(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;
    if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: 'Acesso não autorizado' }, { status: 401 });
    }

    const supabase = getSupabaseServerClient();
    const now = new Date();
    const nowStudio = toZonedTime(now, TIMEZONE);

    const tomorrowStart = fromZonedTime(startOfDay(addDays(nowStudio, 1)), TIMEZONE).toISOString();
    const tomorrowEnd = fromZonedTime(endOfDay(addDays(nowStudio, 1)), TIMEZONE).toISOString();
    const todayEnd = fromZonedTime(endOfDay(nowStudio), TIMEZONE).toISOString();

    // 1. Lembretes de amanhã
    const { data: agendamentosAmanha } = await supabase
      .from('agendamentos')
      .select(`
        id,
        data_hora_inicio,
        clientes (nome, telefone),
        servicos (nome)
      `)
      .eq('status', 'confirmado')
      .eq('lembrete_24h_enviado', false)
      .gte('data_hora_inicio', tomorrowStart)
      .lte('data_hora_inicio', tomorrowEnd);

    let enviados24h = 0;
    for (const ag of agendamentosAmanha || []) {
      const clienteNome = (ag.clientes as any)?.nome || 'Cliente';
      const clienteTel = (ag.clientes as any)?.telefone;
      const servicoNome = (ag.servicos as any)?.nome || 'seu procedimento';
      const dataStudio = toZonedTime(new Date(ag.data_hora_inicio), TIMEZONE);

      if (clienteTel) {
        const texto = `Olá, *${clienteNome}*! ✨\n\nPassando para lembrar do seu horário de *${servicoNome}* no *${STUDIO_CONFIG.name}* amanhã (${format(dataStudio, 'dd/MM')}) às *${format(dataStudio, 'HH:mm')}*.\n\nPor gentileza, confirme sua presença:\n1 - *Confirmar Presença*\n2 - *Preciso Cancelar ou Reagendar*\n\nEstamos ansiosas para receber você! 🌸`;
        const envio = await sendWhatsAppMessage(clienteTel, texto);
        if (envio.success) {
          await supabase.from('agendamentos').update({ lembrete_24h_enviado: true }).eq('id', ag.id);
          enviados24h++;
        }
      }
    }

    // 2. Lembretes do dia (atendimentos de hoje que ainda não começaram)
    const { data: agendamentosHoje } = await supabase
      .from('agendamentos')
      .select(`
        id,
        data_hora_inicio,
        clientes (nome, telefone),
        servicos (nome)
      `)
      .eq('status', 'confirmado')
      .eq('lembrete_2h_enviado', false)
      .gte('data_hora_inicio', now.toISOString())
      .lte('data_hora_inicio', todayEnd);

    let enviadosHoje = 0;
    for (const ag of agendamentosHoje || []) {
      const clienteNome = (ag.clientes as any)?.nome || 'Cliente';
      const clienteTel = (ag.clientes as any)?.telefone;
      const servicoNome = (ag.servicos as any)?.nome || 'seu procedimento';
      const horaFormatada = format(toZonedTime(new Date(ag.data_hora_inicio), TIMEZONE), 'HH:mm');

      if (clienteTel) {
        const texto = `Oi, *${clienteNome}*! Tudo pronto para o seu atendimento de *${servicoNome}* hoje às *${horaFormatada}* no *${STUDIO_CONFIG.name}*.\n\n📍 Endereço: ${STUDIO_CONFIG.address}\n\nSe precisar cancelar ou reagendar, responda:\n2 - *Cancelar ou Reagendar*\n\nAté logo! ✨`;
        const envio = await sendWhatsAppMessage(clienteTel, texto);
        if (envio.success) {
          await supabase.from('agendamentos').update({ lembrete_2h_enviado: true }).eq('id', ag.id);
          enviadosHoje++;
        }
      }
    }

    return NextResponse.json({
      success: true,
      lembretesAmanha: enviados24h,
      lembretesHoje: enviadosHoje,
    });
  } catch (err: any) {
    console.error('Erro no cron reminders:', err);
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
