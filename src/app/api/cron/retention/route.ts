import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendWhatsAppMessage } from '@/lib/evolution';
import { STUDIO_CONFIG } from '@/lib/constants';
import { subHours, subDays } from 'date-fns';

/**
 * REQ-10: Retenção e Reputação Local (compatível com plano Hobby: 1 execução/dia).
 * 1. Avaliação 5 estrelas no Google: atendimentos já finalizados nas últimas 48h.
 * 2. Convite de manutenção: 18 a 21 dias após procedimentos em Gel/Molde F1/Soft Gel.
 * Idempotente via flags no Supabase.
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

    // 1. AVALIAÇÃO GOOGLE: atendimentos encerrados entre 48h atrás e agora
    const { data: atendimentosFinalizados } = await supabase
      .from('agendamentos')
      .select(`
        id,
        clientes (nome, telefone),
        servicos (nome)
      `)
      .eq('status', 'confirmado')
      .eq('avaliacao_enviada', false)
      .gte('data_hora_fim', subHours(now, 48).toISOString())
      .lte('data_hora_fim', now.toISOString());

    let avaliacoesEnviadas = 0;
    for (const item of atendimentosFinalizados || []) {
      const clienteNome = (item.clientes as any)?.nome || 'Cliente';
      const clienteTel = (item.clientes as any)?.telefone;

      if (clienteTel) {
        const reviewUrl = process.env.GOOGLE_REVIEW_LINK || STUDIO_CONFIG.googleReviewUrl;
        const msg = `Olá, *${clienteNome}*! Esperamos que tenha amado sua experiência no *${STUDIO_CONFIG.name}* com a Maria Aparecida! ✨\n\nSua opinião é fundamental para nós. Se puder deixar uma rápida avaliação 5 estrelas no Google, ficaríamos imensamente felizes:\n⭐ ${reviewUrl}\n\nMuito obrigada pelo carinho e preferência! 💖`;

        const envio = await sendWhatsAppMessage(clienteTel, msg);
        if (envio.success) {
          await supabase
            .from('agendamentos')
            .update({ avaliacao_enviada: true, status: 'concluido' })
            .eq('id', item.id);
          avaliacoesEnviadas++;
        }
      }
    }

    // 2. CONVITE DE MANUTENÇÃO (18 a 21 dias atrás, serviços com elegivel_manutencao = true)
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
      .gte('data_hora_fim', subDays(now, 21).toISOString())
      .lte('data_hora_fim', subDays(now, 18).toISOString());

    const elegiveis = (atendimentosManutencao || []).filter(
      (a) => (a.servicos as any)?.elegivel_manutencao === true
    );

    let convitesEnviados = 0;
    for (const item of elegiveis) {
      const clienteNome = (item.clientes as any)?.nome || 'Cliente';
      const clienteTel = (item.clientes as any)?.telefone;
      const servicoNome = (item.servicos as any)?.nome || 'seu alongamento/gel';

      if (clienteTel) {
        const msg = `Olá, *${clienteNome}*! ✨\n\nJá se passaram cerca de 18 dias desde o seu procedimento de *${servicoNome}* no *${STUDIO_CONFIG.name}*.\n\nPara preservar a estrutura e a saúde das suas unhas naturais, este é o momento ideal para a sua *Manutenção Especializada*!\n\nDeseja consultar os horários disponíveis para esta semana?\n1 - *Sim, quero ver horários de manutenção*\n2 - *Ainda não*`;

        const envio = await sendWhatsAppMessage(clienteTel, msg);
        if (envio.success) {
          await supabase
            .from('agendamentos')
            .update({ convite_manutencao_enviado: true })
            .eq('id', item.id);
          convitesEnviados++;
        }
      }
    }

    return NextResponse.json({
      success: true,
      avaliacoesEnviadas,
      convitesManutencao: convitesEnviados,
    });
  } catch (err: any) {
    console.error('Erro no cron retention:', err);
    return NextResponse.json({ error: err?.message }, { status: 500 });
  }
}
