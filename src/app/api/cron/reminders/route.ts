import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/evolution';
import { STUDIO_CONFIG } from '@/lib/constants';
import { format, addHours, subMinutes, addMinutes } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

/**
 * REQ-09: Lembretes Anti-Falta 24h e 2h antes
 * Executado a cada 15 minutos via Vercel Cron.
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

    // 1. Processar lembretes de 24 horas antes (janela de 23h a 25h)
    const target24hStart = addHours(now, 23).toISOString();
    const target24hEnd = addHours(now, 25).toISOString();

    const { data: agendamentos24h } = await supabase
      .from('agendamentos')
      .select(`
        id,
        data_hora_inicio,
        clientes (nome, telefone),
        servicos (nome)
      `)
      .eq('status', 'confirmado')
      .eq('lembrete_24h_enviado', false)
      .gte('data_hora_inicio', target24hStart)
      .lte('data_hora_inicio', target24hEnd);

    if (agendamentos24h && agendamentos24h.length > 0) {
      for (const ag of agendamentos24h) {
        const clienteNome = (ag.clientes as any)?.nome || 'Cliente';
        const clienteTel = (ag.clientes as any)?.telefone;
        const servicoNome = (ag.servicos as any)?.nome || 'seu procedimento';
        const dataStudio = toZonedTime(new Date(ag.data_hora_inicio), TIMEZONE);
        const horaFormatada = format(dataStudio, 'HH:mm');
        const dataFormatada = format(dataStudio, 'dd/MM');

        if (clienteTel) {
          const texto = `Olá, *${clienteNome}*! ✨\n\nPassando para lembrar do seu horário de *${servicoNome}* no *${STUDIO_CONFIG.name}* amanhã (${dataFormatada}) às *${horaFormatada}*.\n\nPor gentileza, confirme sua presença:\n1 - *Confirmar Presença*\n2 - *Preciso Cancelar ou Reagendar*\n\nEstamos ansiosas para receber você! 🌸`;
          await sendWhatsAppMessage(clienteTel, texto);

          await supabase
            .from('agendamentos')
            .update({ lembrete_24h_enviado: true })
            .eq('id', ag.id);
        }
      }
    }

    // 2. Processar lembretes de 2 horas antes (janela de 90min a 150min)
    const target2hStart = addMinutes(now, 90).toISOString();
    const target2hEnd = addMinutes(now, 150).toISOString();

    const { data: agendamentos2h } = await supabase
      .from('agendamentos')
      .select(`
        id,
        data_hora_inicio,
        clientes (nome, telefone),
        servicos (nome)
      `)
      .eq('status', 'confirmado')
      .eq('lembrete_2h_enviado', false)
      .gte('data_hora_inicio', target2hStart)
      .lte('data_hora_inicio', target2hEnd);

    if (agendamentos2h && agendamentos2h.length > 0) {
      for (const ag of agendamentos2h) {
        const clienteNome = (ag.clientes as any)?.nome || 'Cliente';
        const clienteTel = (ag.clientes as any)?.telefone;
        const servicoNome = (ag.servicos as any)?.nome || 'seu procedimento';
        const horaFormatada = format(toZonedTime(new Date(ag.data_hora_inicio), TIMEZONE), 'HH:mm');

        if (clienteTel) {
          const texto = `Oi, *${clienteNome}*! Tudo pronto para o seu atendimento de *${servicoNome}* hoje às *${horaFormatada}* no *${STUDIO_CONFIG.name}*.\n\n📍 Endereço: ${STUDIO_CONFIG.address}\n\nAté logo! ✨`;
          await sendWhatsAppMessage(clienteTel, texto);

          await supabase
            .from('agendamentos')
            .update({ lembrete_2h_enviado: true })
            .eq('id', ag.id);
        }
      }
    }

    return NextResponse.json({
      success: true,
      lembretes24h: agendamentos24h?.length || 0,
      lembretes2h: agendamentos2h?.length || 0,
    });
  } catch (err: any) {
    console.error('Erro no cron reminders:', err);
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
