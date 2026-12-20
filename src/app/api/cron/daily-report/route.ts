import { NextRequest, NextResponse } from 'next/server';
import { verifyCronRequest } from '@/lib/request-auth';
import { getSupabaseServerClient } from '@/lib/supabase';
import { sendTodayReminders } from '@/lib/daily-routines';
import { isWhatsAppConnected, sendWhatsAppMessage } from '@/lib/evolution';
import { logError } from '@/lib/log-safe';
import { STUDIO_CONFIG } from '@/lib/constants';
import { getStudioDateParts } from '@/lib/date-anchor';
import { listCalendarDayEvents } from '@/lib/google-calendar';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

type Rel<T> = T | T[] | null | undefined;
function one<T>(rel: Rel<T>): T | null {
  if (!rel) return null;
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

function normalizeCmp(value?: string | null): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

interface UnifiedReportItem {
  source: 'supabase' | 'google_calendar';
  startMs: number;
  horaLabel: string;
  titulo: string;
  clienteNome?: string;
  clienteTel?: string;
  servicoNome?: string;
  statusLabel?: string;
  observacoes?: string | null;
}

/**
 * REQ-08: Relatório Matinal às 07:00 BRT
 * Dispara no WhatsApp da proprietária (Maria Aparecida) o consolidado do dia,
 * unificando agendamentos do Supabase (Dorothy + manuais /admin) e eventos diretos do Google Calendar.
 */
export async function GET(req: NextRequest) {
  try {
    // Validação do token de segurança do Cron
    const denied = verifyCronRequest(req);
    if (denied) return denied;

    const ownerPhone = process.env.OWNER_WHATSAPP_NUMBER || process.env.OWNER_PHONE_NUMBER;
    if (!ownerPhone) {
      console.error('[CRON] OWNER_WHATSAPP_NUMBER / OWNER_PHONE_NUMBER não configurado.');
      return NextResponse.json({ success: false, error: 'Número da proprietária não configurado' }, { status: 500 });
    }
    if (!(await isWhatsAppConnected())) {
      console.error('[CRON] WhatsApp desconectado: relatório e lembretes da manhã não enviados.');
      return NextResponse.json({ success: false, error: 'WhatsApp desconectado' }, { status: 503 });
    }

    const supabase = getSupabaseServerClient();
    // Na rotina das 10:00 os atendimentos da manhã já teriam começado: o lembrete deles sai agora.
    const lembretesManha = await sendTodayReminders(supabase, { onlyMorning: true }).catch((error: unknown) => {
      logError('[CRON] Falha nos lembretes da manhã:', error);
      return null;
    });
    const todayParts = getStudioDateParts(new Date(), TIMEZONE);
    const todayIso = todayParts.isoDate; // YYYY-MM-DD em America/Sao_Paulo
    const dataFormatada = todayParts.brDate; // DD/MM/YYYY

    // Janela exata no fuso de Brasília (America/Sao_Paulo)
    const todayStartBr = `${todayIso}T00:00:00-03:00`;
    const todayEndBr = `${todayIso}T23:59:59-03:00`;

    const [agRes, calendarEvents] = await Promise.all([
      supabase
        .from('agendamentos')
        .select(`
          id,
          google_event_id,
          data_hora_inicio,
          data_hora_fim,
          status,
          observacoes,
          clientes (nome, telefone),
          servicos (nome, duracao_minutos)
        `)
        .gte('data_hora_inicio', todayStartBr)
        .lte('data_hora_inicio', todayEndBr)
        .neq('status', 'cancelado')
        .order('data_hora_inicio', { ascending: true }),
      listCalendarDayEvents(todayStartBr, todayEndBr, 5000),
    ]);

    if (agRes.error) {
      logError('[CRON] Erro ao buscar agendamentos do dia:', agRes.error);
      return NextResponse.json({ success: false, error: 'Falha ao buscar agendamentos' }, { status: 500 });
    }

    const agendamentos = agRes.data || [];

    const knownGoogleIds = new Set<string>();
    const supabaseItems: Array<{
      item: UnifiedReportItem;
      horaInicio: string;
      matchHaystack: string;
    }> = [];

    for (const ag of agendamentos) {
      if (ag.google_event_id) {
        knownGoogleIds.add(String(ag.google_event_id));
      }

      const startParts = getStudioDateParts(new Date(ag.data_hora_inicio), TIMEZONE);
      const endParts = getStudioDateParts(new Date(ag.data_hora_fim), TIMEZONE);
      const cliente = one(ag.clientes as Rel<{ nome?: string; telefone?: string }>);
      const servico = one(ag.servicos as Rel<{ nome?: string; duracao_minutos?: number }>);

      const clienteNome = cliente?.nome?.trim() || 'Cliente (Manual)';
      const clienteTel = cliente?.telefone?.trim() || '';
      const servicoNome = servico?.nome?.trim() || ag.observacoes?.trim() || 'Atendimento Manual';
      const statusNorm = (ag.status || '').trim();
      const statusLabel =
        statusNorm && statusNorm.toLowerCase() !== 'confirmado' ? statusNorm : undefined;

      const startMs = new Date(ag.data_hora_inicio).getTime();
      supabaseItems.push({
        horaInicio: startParts.timeHm,
        matchHaystack: normalizeCmp(`${clienteNome} ${servicoNome} ${ag.observacoes || ''}`),
        item: {
          source: 'supabase',
          startMs,
          horaLabel: `${startParts.timeHm} - ${endParts.timeHm}`,
          titulo: servicoNome,
          clienteNome,
          clienteTel,
          servicoNome,
          statusLabel,
          observacoes: ag.observacoes?.trim() || null,
        },
      });
    }

    const unifiedItems: UnifiedReportItem[] = supabaseItems.map((s) => s.item);

    // Adiciona compromissos criados diretamente no Google Calendar sem duplicar os já vindos do Supabase
    for (const ev of calendarEvents ?? []) {
      if (knownGoogleIds.has(ev.id)) continue;

      const evStartParts = getStudioDateParts(new Date(ev.startIso), TIMEZONE);
      const evEndParts = getStudioDateParts(new Date(ev.endIso), TIMEZONE);
      const evTitleNorm = normalizeCmp(ev.summary);

      const duplicateByTimeAndTitle = supabaseItems.some((s) => {
        if (s.horaInicio !== evStartParts.timeHm) return false;
        if (!evTitleNorm) return false;
        return (
          s.matchHaystack.includes(evTitleNorm) ||
          evTitleNorm.includes(normalizeCmp(s.item.clienteNome)) ||
          evTitleNorm.includes(normalizeCmp(s.item.servicoNome))
        );
      });
      if (duplicateByTimeAndTitle) continue;

      const horaLabel = ev.isAllDay ? 'Dia inteiro' : `${evStartParts.timeHm} - ${evEndParts.timeHm}`;
      unifiedItems.push({
        source: 'google_calendar',
        startMs: new Date(ev.startIso).getTime(),
        horaLabel,
        titulo: ev.summary || 'Compromisso Google Agenda',
        observacoes: ev.description,
      });
    }

    // Ordenação cronológica do mais cedo para o mais tarde
    unifiedItems.sort((a, b) => a.startMs - b.startMs);

    let mensagem = `✨ *Bom dia, Maria Aparecida! Agenda MA Studio Beauty* ✨\n`;
    mensagem += `📅 Data: *${dataFormatada}*\n`;
    mensagem += `📍 Local: ${STUDIO_CONFIG.city}/RS\n\n`;

    if (!calendarEvents) {
      mensagem += `⚠️ Não consegui ler o Google Agenda agora. Confira no aplicativo se há compromissos marcados só por lá.\n\n`;
    }

    if (unifiedItems.length === 0) {
      mensagem += `Hoje não há atendimentos ou compromissos marcados até o momento.\nTenha um excelente e produtivo dia! 🌸`;
    } else {
      mensagem += `📋 *Agenda consolidada de hoje (${unifiedItems.length}):*\n\n`;

      unifiedItems.forEach((item, idx) => {
        mensagem += `${idx + 1}. ⏰ *${item.horaLabel}*\n`;
        if (item.source === 'supabase') {
          mensagem += `   👤 Cliente: *${item.clienteNome}*\n`;
          mensagem += `   💅 Procedimento: *${item.servicoNome}*\n`;
          if (item.statusLabel) mensagem += `   🏷️ Status: ${item.statusLabel}\n`;
          if (item.clienteTel) mensagem += `   📱 WhatsApp: ${item.clienteTel}\n`;
          if (item.observacoes && item.observacoes !== item.servicoNome) {
            mensagem += `   📝 Obs: ${item.observacoes}\n`;
          }
        } else {
          mensagem += `   📆 Google Agenda: *${item.titulo}*\n`;
          if (item.observacoes) mensagem += `   📝 Detalhes: ${item.observacoes}\n`;
        }
        mensagem += `\n`;
      });

      mensagem += `Desejamos um dia maravilhoso de muito sucesso e beleza! ✨`;
    }

    const whatsappResult = await sendWhatsAppMessage(ownerPhone, mensagem);
    return NextResponse.json(
      {
        success: whatsappResult.success,
        data: dataFormatada,
        totalAgendamentos: unifiedItems.length,
        supabaseCount: supabaseItems.length,
        googleCalendarExtraCount: unifiedItems.length - supabaseItems.length,
        googleCalendarDisponivel: calendarEvents !== null,
        lembretesManha,
        ...(whatsappResult.success ? {} : { whatsappError: whatsappResult.error }),
      },
      { status: whatsappResult.success ? 200 : 502 }
    );
  } catch (error) {
    logError('[CRON] Erro no relatório diário:', error);
    return NextResponse.json({ success: false, error: 'Falha no relatório diário' }, { status: 500 });
  }
}
