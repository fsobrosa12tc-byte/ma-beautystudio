import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/evolution';
import { STUDIO_CONFIG } from '@/lib/constants';
import { format, startOfDay, endOfDay } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

/**
 * REQ-08: Relatório Matinal às 07:00 BRT
 * Dispara no WhatsApp da proprietária (Maria Aparecida) o consolidado do dia.
 */
export async function GET(req: NextRequest) {
  try {
    // Validação do token de segurança do Cron
    const authHeader = req.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;

    if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: 'Acesso não autorizado' }, { status: 401 });
    }

    const supabase = getSupabaseServerClient();
    const nowStudio = toZonedTime(new Date(), TIMEZONE);

    // Início e fim do dia atual no fuso de Manoel Viana/RS
    const todayStartUtc = fromZonedTime(startOfDay(nowStudio), TIMEZONE).toISOString();
    const todayEndUtc = fromZonedTime(endOfDay(nowStudio), TIMEZONE).toISOString();

    const { data: agendamentos, error } = await supabase
      .from('agendamentos')
      .select(`
        id,
        data_hora_inicio,
        data_hora_fim,
        status,
        observacoes,
        clientes (nome, telefone),
        servicos (nome, duracao_minutos)
      `)
      .gte('data_hora_inicio', todayStartUtc)
      .lte('data_hora_inicio', todayEndUtc)
      .eq('status', 'confirmado')
      .order('data_hora_inicio', { ascending: true });

    if (error) {
      console.error('Erro ao buscar agendamentos do dia:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const ownerPhone = process.env.OWNER_WHATSAPP_NUMBER || process.env.OWNER_PHONE_NUMBER;
    if (!ownerPhone) {
      return NextResponse.json({ warning: 'OWNER_WHATSAPP_NUMBER / OWNER_PHONE_NUMBER não configurado' }, { status: 200 });
    }

    const dataFormatada = format(nowStudio, 'dd/MM/yyyy');
    let mensagem = `✨ *Bom dia, Maria Aparecida! Agenda MA Studio Beauty* ✨\n`;
    mensagem += `📅 Data: *${dataFormatada}*\n`;
    mensagem += `📍 Local: ${STUDIO_CONFIG.city}/RS\n\n`;

    if (!agendamentos || agendamentos.length === 0) {
      mensagem += `Hoje não há atendimentos marcados no sistema até o momento.\nTenha um excelente e produtivo dia! 🌸`;
    } else {
      mensagem += `📋 *Atendimentos confirmados para hoje (${agendamentos.length}):*\n\n`;

      agendamentos.forEach((ag, idx) => {
        const horaInicio = format(toZonedTime(new Date(ag.data_hora_inicio), TIMEZONE), 'HH:mm');
        const horaFim = format(toZonedTime(new Date(ag.data_hora_fim), TIMEZONE), 'HH:mm');
        const clienteNome = (ag.clientes as any)?.nome || 'Cliente';
        const clienteTel = (ag.clientes as any)?.telefone || '';
        const servicoNome = (ag.servicos as any)?.nome || 'Procedimento';

        mensagem += `${idx + 1}. ⏰ *${horaInicio} - ${horaFim}*\n`;
        mensagem += `   👤 Cliente: *${clienteNome}*\n`;
        mensagem += `   💅 Procedimento: *${servicoNome}*\n`;
        if (clienteTel) mensagem += `   📱 WhatsApp: ${clienteTel}\n`;
        if (ag.observacoes) mensagem += `   📝 Obs: ${ag.observacoes}\n`;
        mensagem += `\n`;
      });

      mensagem += `Desejamos um dia maravilhoso de muito sucesso e beleza! ✨`;
    }

    const whatsappResult = await sendWhatsAppMessage(ownerPhone, mensagem);
    if (!whatsappResult.success) {
      return NextResponse.json(
        {
          success: false,
          data: dataFormatada,
          totalAgendamentos: agendamentos?.length || 0,
          whatsappError: whatsappResult.error,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      data: dataFormatada,
      totalAgendamentos: agendamentos?.length || 0,
      whatsappSentTo: ownerPhone,
    });
  } catch (err: any) {
    console.error('Erro no cron daily-report:', err);
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
