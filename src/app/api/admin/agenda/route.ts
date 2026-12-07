import { NextRequest, NextResponse } from 'next/server';
import { google } from 'googleapis';
import { fromZonedTime } from 'date-fns-tz';
import { requireAdminApi } from '@/lib/admin-auth';
import { getStudioDateParts } from '@/lib/date-anchor';
import { cancelAppointmentEvent, updateAppointmentEvent } from '@/lib/google-calendar';
import { getStudioScheduleConfig, updateStudioScheduleConfig } from '@/lib/studio-config';
import { getSupabaseServerClient } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

type Rel<T> = T | T[] | null;
interface AgendamentoRow {
  id: string;
  data_hora_inicio: string;
  data_hora_fim: string;
  status: 'confirmado' | 'cancelado' | 'concluido';
  lembrete_24h_enviado: boolean;
  lembrete_2h_enviado: boolean;
  google_event_id: string | null;
  observacoes: string | null;
  clientes: Rel<{ nome: string; telefone: string }>;
  servicos: Rel<{ nome: string; duracao_minutos?: number }>;
}

function one<T>(rel: Rel<T>): T | null {
  if (!rel) return null;
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

function monthBounds(monthParam: string | null) {
  const nowMonth = getStudioDateParts(new Date(), TIMEZONE).isoDate.slice(0, 7);
  const valid = monthParam && /^\d{4}-\d{2}$/.test(monthParam) ? monthParam : nowMonth;
  const [y, m] = valid.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthStr = `${y}-${String(m).padStart(2, '0')}`;
  const startIso = fromZonedTime(`${monthStr}-01T00:00:00`, TIMEZONE).toISOString();
  const endIso = fromZonedTime(`${monthStr}-${String(lastDay).padStart(2, '0')}T23:59:59.999`, TIMEZONE).toISOString();
  return { month: monthStr, startIso, endIso };
}

async function fetchBlocks(startIso: string, endIso: string, knownEventIds: Set<string>) {
  try {
    const email = process.env.GOOGLE_CLIENT_EMAIL;
    const key = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    if (!email || !key || !calendarId) return [];

    const auth = new google.auth.JWT({
      email,
      key,
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    });
    const calendar = google.calendar({ version: 'v3', auth });
    const res = await calendar.events.list({
      calendarId,
      timeMin: startIso,
      timeMax: endIso,
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 250,
    });

    const blocks: { id: string; inicio: string; fim: string; titulo: string }[] = [];
    for (const e of res.data.items || []) {
      if (!e.id || knownEventIds.has(e.id) || e.status === 'cancelled') continue;
      if (e.start?.dateTime && e.end?.dateTime) {
        blocks.push({
          id: e.id,
          inicio: e.start.dateTime,
          fim: e.end.dateTime,
          titulo: e.summary || 'Horário bloqueado',
        });
      } else if (e.start?.date && e.end?.date && e.transparency !== 'transparent') {
        blocks.push({
          id: e.id,
          inicio: fromZonedTime(`${e.start.date}T00:00:00`, TIMEZONE).toISOString(),
          fim: fromZonedTime(`${e.end.date}T00:00:00`, TIMEZONE).toISOString(),
          titulo: e.summary || 'Dia bloqueado no Google Calendar',
        });
      }
    }
    return blocks;
  } catch (err) {
    console.error('Falha ao sincronizar bloqueios do Google Calendar:', err);
    return [];
  }
}

/** GET /api/admin/agenda?month=YYYY-MM */
export async function GET(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { month, startIso, endIso } = monthBounds(req.nextUrl.searchParams.get('month'));

  try {
    const supabase = getSupabaseServerClient();

    const [config, agResult, servicosResult] = await Promise.all([
      getStudioScheduleConfig(supabase),
      supabase
        .from('agendamentos')
        .select(
          'id, data_hora_inicio, data_hora_fim, status, lembrete_24h_enviado, lembrete_2h_enviado, google_event_id, observacoes, clientes(nome, telefone), servicos(nome, duracao_minutos)'
        )
        .lt('data_hora_inicio', endIso)
        .gt('data_hora_fim', startIso)
        .order('data_hora_inicio', { ascending: true }),
      supabase.from('servicos').select('nome, duracao_minutos').order('duracao_minutos', { ascending: true }),
    ]);

    if (agResult.error) {
      console.error('Erro ao listar agendamentos:', agResult.error);
      return NextResponse.json({ error: 'Falha ao carregar agendamentos' }, { status: 500 });
    }

    const rows = (agResult.data || []) as unknown as AgendamentoRow[];
    const knownIds = new Set(rows.map((r) => r.google_event_id).filter((v): v is string => Boolean(v)));

    const agendamentos = rows.map((r) => {
      const cliente = one(r.clientes);
      const servico = one(r.servicos);
      return {
        id: r.id,
        inicio: r.data_hora_inicio,
        fim: r.data_hora_fim,
        status: r.status,
        lembrete24h: r.lembrete_24h_enviado,
        lembrete2h: r.lembrete_2h_enviado,
        observacoes: r.observacoes,
        clienteNome: cliente?.nome || 'Cliente',
        clienteTelefone: (cliente?.telefone || '').replace(/\D/g, ''),
        servico: servico?.nome || 'Procedimento',
      };
    });

    const bloqueios = await fetchBlocks(startIso, endIso, knownIds);

    return NextResponse.json({
      month,
      timezone: TIMEZONE,
      config,
      servicos: (servicosResult.data || []).map((s) => ({
        nome: s.nome as string,
        duracaoMinutos: Number(s.duracao_minutos) || 60,
      })),
      agendamentos,
      bloqueios,
    });
  } catch (err) {
    console.error('Erro /api/admin/agenda GET:', err);
    return NextResponse.json({ error: 'Falha ao carregar a agenda' }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/agenda
 * - action: 'update_config' -> atualiza liberarSabado / liberarDomingo / expediente
 * - action: 'edit_appointment' -> corrige Nome, Telefone ou Serviço no Supabase + Google Calendar
 * - action: 'cancel_appointment' -> cancela agendamento no Google Calendar + Supabase
 */
export async function PATCH(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const action = body?.action;

    if (action === 'update_config') {
      const config = await updateStudioScheduleConfig({
        liberarSabado: typeof body.liberarSabado === 'boolean' ? body.liberarSabado : undefined,
        liberarDomingo: typeof body.liberarDomingo === 'boolean' ? body.liberarDomingo : undefined,
        horarioInicio: typeof body.horarioInicio === 'string' ? body.horarioInicio : undefined,
        horarioFim: typeof body.horarioFim === 'string' ? body.horarioFim : undefined,
        intervaloMinutos: typeof body.intervaloMinutos === 'number' ? body.intervaloMinutos : undefined,
      });
      return NextResponse.json({ success: true, config });
    }

    if (action === 'edit_appointment') {
      if (!body.agendamentoId) {
        return NextResponse.json({ error: 'ID do agendamento obrigatório' }, { status: 400 });
      }
      const res = await updateAppointmentEvent({
        agendamentoId: String(body.agendamentoId),
        novoNomeCliente: typeof body.novoNomeCliente === 'string' ? body.novoNomeCliente : undefined,
        novoTelefone: typeof body.novoTelefone === 'string' ? body.novoTelefone : undefined,
        novoServicoNome: typeof body.novoServicoNome === 'string' ? body.novoServicoNome : undefined,
      });
      if (!res.success) {
        return NextResponse.json({ error: res.error || 'Falha ao editar agendamento' }, { status: 409 });
      }
      return NextResponse.json(res);
    }

    if (action === 'cancel_appointment') {
      if (!body.agendamentoId) {
        return NextResponse.json({ error: 'ID do agendamento obrigatório' }, { status: 400 });
      }
      const res = await cancelAppointmentEvent({
        agendamentoId: String(body.agendamentoId),
        motivo: typeof body.motivo === 'string' ? body.motivo : 'Cancelado pelo painel /admin',
      });
      if (!res.success) {
        return NextResponse.json({ error: res.error || 'Falha ao cancelar agendamento' }, { status: 500 });
      }
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Ação inválida' }, { status: 400 });
  } catch (err) {
    console.error('Erro /api/admin/agenda PATCH:', err);
    return NextResponse.json({ error: 'Falha ao processar alteração na agenda' }, { status: 500 });
  }
}
