import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/evolution';
import { STUDIO_CONFIG } from '@/lib/constants';
import { subHours, subDays } from 'date-fns';

/**
 * REQ-10: Retenção e Reputação Local
 * 1. Avaliação 5 estrelas no Google Perfil da Empresa (2 horas após o atendimento)
 * 2. Convite de manutenção preventiva (18 a 20 dias após procedimentos em Gel/Molde F1/Soft Gel)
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

    // 1. AVALIAÇÃO GOOGLE: Atendimentos que terminaram há 2 horas (janela entre 2h e 4h atrás)
    const reviewWindowStart = subHours(now, 4).toISOString();
    const reviewWindowEnd = subHours(now, 2).toISOString();

    const { data: atendimentosFinalizados } = await supabase
      .from('agendamentos')
      .select(`
        id,
        clientes (nome, telefone),
        servicos (nome)
      `)
      .eq('status', 'confirmado')
      .eq('avaliacao_enviada', false)
      .gte('data_hora_fim', reviewWindowStart)
      .lte('data_hora_fim', reviewWindowEnd);

    if (atendimentosFinalizados && atendimentosFinalizados.length > 0) {
      for (const item of atendimentosFinalizados) {
        const clienteNome = (item.clientes as any)?.nome || 'Cliente';
        const clienteTel = (item.clientes as any)?.telefone;

        if (clienteTel) {
          const reviewUrl = process.env.GOOGLE_REVIEW_LINK || STUDIO_CONFIG.googleReviewUrl;
          const msg = `Olá, *${clienteNome}*! Esperamos que tenha amado sua experiência hoje no *${STUDIO_CONFIG.name}* com a Maria Aparecida! ✨\n\nSua opinião é fundamental para nós. Se puder deixar uma rápida avaliação 5 estrelas no Google, ficaríamos imensamente felizes:\n⭐ ${reviewUrl}\n\nMuito obrigado pelo carinho e preferência! 💖`;

          await sendWhatsAppMessage(clienteTel, msg);

          await supabase
            .from('agendamentos')
            .update({ avaliacao_enviada: true, status: 'concluido' })
            .eq('id', item.id);
        }
      }
    }

    // 2. CONVITE DE MANUTENÇÃO PREVENTIVA (18 a 20 dias atrás em serviços com elegivel_manutencao = true)
    const maintenanceWindowStart = subDays(now, 21).toISOString();
    const maintenanceWindowEnd = subDays(now, 18).toISOString();

    const { data: atendimentosManutencao } = await supabase
      .from('agendamentos')
      .select(`
        id,
        data_hora_fim,
        clientes (nome, telefone),
        servicos (nome, elegivel_manutencao)
      `)
      .eq('status', 'concluido')
      .eq('convite_manutencao_enviado', false)
      .gte('data_hora_fim', maintenanceWindowStart)
      .lte('data_hora_fim', maintenanceWindowEnd);

    const elegiveis = (atendimentosManutencao || []).filter(
      (a) => (a.servicos as any)?.elegivel_manutencao === true
    );

    if (elegiveis.length > 0) {
      for (const item of elegiveis) {
        const clienteNome = (item.clientes as any)?.nome || 'Cliente';
        const clienteTel = (item.clientes as any)?.telefone;
        const servicoNome = (item.servicos as any)?.nome || 'seu alongamento/gel';

        if (clienteTel) {
          const msg = `Olá, *${clienteNome}*! ✨\n\nJá se passaram cerca de 18 dias desde que realizamos o seu procedimento de *${servicoNome}* no *${STUDIO_CONFIG.name}*.\n\nPara preservar a estrutura e a saúde das suas unhas naturais, este é o momento ideal para a sua *Manutenção Especializada*!\n\nDeseja consultar os horários disponíveis para esta semana?\n1 - *Sim, quero ver horários de manutenção*\n2 - *Ainda não*`;

          await sendWhatsAppMessage(clienteTel, msg);

          await supabase
            .from('agendamentos')
            .update({ convite_manutencao_enviado: true })
            .eq('id', item.id);
        }
      }
    }

    return NextResponse.json({
      success: true,
      avaliacoesEnviadas: atendimentosFinalizados?.length || 0,
      convitesManutencao: elegiveis.length,
    });
  } catch (err: any) {
    console.error('Erro no cron retention:', err);
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
