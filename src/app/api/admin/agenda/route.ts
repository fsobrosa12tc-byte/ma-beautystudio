import { NextRequest, NextResponse } from 'next/server';
import { google } from 'googleapis';
import { addDays, startOfDay, endOfDay } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { requireAdminApi } from '@/lib/admin-auth';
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
  servicos: Rel<{ nome: string }>;
}

function one<T>(rel: Rel<T>): T | null {
  if (!rel) return null;
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

function rangeBounds(range: string) {
  const nowStudio = toZonedTime(new Date(), TIMEZONE);
  let first = startOfDay(nowStudio);
  let last = endOfDay(nowStudio);

  if (range === 'amanha') {
    first = startOfDay(addDays(nowStudio, 1));
    last = endOfDay(addDays(nowStudio, 1));
  } else if (range === '7dias') {
    last = endOfDay(addDays(nowStudio, 6));
  }
  return {
    startIso: fromZonedTime(first, TIMEZONE).toISOString(),
    endIso: fromZonedTime(last, TIMEZONE).toISOString(),
  };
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
    });

    return (res.data.items || [])
      .filter((e) => e.id && !knownEventIds.has(e.id) && e.start?.dateTime && e.end?.dateTime)
      .map((e) => ({
        id: e.id as string,
        inicio: e.start!.dateTime as string,
        fim: e.end!.dateTime as string,
        titulo: e.summary || 'Horário bloqueado',
      }));
  } catch (err) {
    console.error('Falha ao sincronizar bloqueios do Google Calendar:', err);
    return [];
  }
}

/** GET /api/admin/agenda?range=hoje|amanha|7dias */
export async function GET(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const rangeParam = req.nextUrl.searchParams.get('range') || 'hoje';
  const range = ['hoje', 'amanha', '7dias'].includes(rangeParam) ? rangeParam : 'hoje';
  const { startIso, endIso } = rangeBounds(range);

  try {
    const supabase = getSupabaseServerClient();
    const { data, error } = await supabase
      .from('agendamentos')
      .select(
        'id, data_hora_inicio, data_hora_fim, status, lembrete_24h_enviado, lembrete_2h_enviado, google_event_id, observacoes, clientes(nome, telefone), servicos(nome)'
      )
      .gte('data_hora_inicio', startIso)
      .lte('data_hora_inicio', endIso)
      .order('data_hora_inicio', { ascending: true });

    if (error) {
      console.error('Erro ao listar agendamentos:', error);
      return NextResponse.json({ error: 'Falha ao carregar agendamentos' }, { status: 500 });
    }

    const rows = (data || []) as unknown as AgendamentoRow[];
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

    return NextResponse.json({ range, timezone: TIMEZONE, agendamentos, bloqueios });
  } catch (err) {
    console.error('Erro /api/admin/agenda:', err);
    return NextResponse.json({ error: 'Falha ao carregar a agenda' }, { status: 500 });
  }
}
