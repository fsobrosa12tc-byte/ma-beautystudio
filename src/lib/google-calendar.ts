import { google, calendar_v3 } from 'googleapis';
import type { SupabaseClient } from '@supabase/supabase-js';
import { addMinutes, format, isAfter, isBefore } from 'date-fns';
import { fromZonedTime, toZonedTime } from 'date-fns-tz';
import { getSupabaseServerClient } from './supabase';
import { STUDIO_CONFIG } from './constants';
import { describeStudioYmd, getStudioDateParts } from './date-anchor';
import { getPhoneSearchVariants } from './dorothy-actions';
import { getStudioScheduleConfig, type StudioScheduleConfig } from './studio-config';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

/**
 * Cria cliente autenticado com Google Service Account para manipulação da Agenda
 */
function getCalendarClient(): calendar_v3.Calendar {
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
  let privateKey = process.env.GOOGLE_PRIVATE_KEY;

  if (!clientEmail || !privateKey) {
    throw new Error('Credenciais da Service Account do Google Calendar não configuradas.');
  }

  privateKey = privateKey.replace(/\\n/g, '\n');

  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ['https://www.googleapis.com/auth/calendar'],
  });

  return google.calendar({ version: 'v3', auth });
}

/**
 * Lista eventos ocupados no Google Calendar para um intervalo único com timeout curto,
 * evitando múltiplas chamadas por dia e travamentos na resposta do webhook.
 */
export async function listCalendarBusyIntervals(
  timeMinIso: string,
  timeMaxIso: string,
  timeoutMs: number = 3000
): Promise<Array<{ start: Date; end: Date }>> {
  const calendarId = process.env.GOOGLE_CALENDAR_ID;
  if (!calendarId) return [];

  try {
    const calendar = getCalendarClient();
    const res = await calendar.events.list(
      {
        calendarId,
        timeMin: timeMinIso,
        timeMax: timeMaxIso,
        singleEvents: true,
        orderBy: 'startTime',
      },
      { timeout: timeoutMs }
    );

    const intervals: Array<{ start: Date; end: Date }> = [];
    for (const event of res.data.items || []) {
      if (event.status === 'cancelled' || event.transparency === 'transparent') continue;
      if (event.start?.dateTime && event.end?.dateTime) {
        intervals.push({
          start: new Date(event.start.dateTime),
          end: new Date(event.end.dateTime),
        });
      } else if (event.start?.date && event.end?.date) {
        intervals.push({
          start: fromZonedTime(`${event.start.date}T00:00:00`, TIMEZONE),
          end: fromZonedTime(`${event.end.date}T00:00:00`, TIMEZONE),
        });
      }
    }
    return intervals;
  } catch (err) {
    console.warn('[GOOGLE CALENDAR] Timeout/erro ao listar intervalo rápido:', err);
    return [];
  }
}

export interface CalendarDayEventItem {
  id: string;
  summary: string;
  description: string | null;
  startIso: string;
  endIso: string;
  isAllDay: boolean;
}

/**
 * Lista todos os eventos de um dia no Google Calendar (singleEvents: true),
 * incluindo compromissos criados manualmente pela proprietária no app Agenda.
 */
export async function listCalendarDayEvents(
  timeMin: string,
  timeMax: string,
  timeoutMs: number = 5000
): Promise<CalendarDayEventItem[]> {
  const calendarId = process.env.GOOGLE_CALENDAR_ID || 'mabeatystudio@gmail.com';
  if (!calendarId) return [];

  try {
    const calendar = getCalendarClient();
    const res = await calendar.events.list(
      {
        calendarId,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: 'startTime',
      },
      { timeout: timeoutMs }
    );

    const events: CalendarDayEventItem[] = [];
    for (const event of res.data.items || []) {
      if (!event.id || event.status === 'cancelled') continue;
      if (event.start?.dateTime && event.end?.dateTime) {
        events.push({
          id: event.id,
          summary: (event.summary || '').trim(),
          description: event.description ? event.description.trim() : null,
          startIso: event.start.dateTime,
          endIso: event.end.dateTime,
          isAllDay: false,
        });
      } else if (event.start?.date && event.end?.date) {
        events.push({
          id: event.id,
          summary: (event.summary || '').trim(),
          description: event.description ? event.description.trim() : null,
          startIso: `${event.start.date}T00:00:00-03:00`,
          endIso: `${event.start.date}T23:59:59-03:00`,
          isAllDay: true,
        });
      }
    }
    return events;
  } catch (err) {
    console.warn('[GOOGLE CALENDAR] Erro ao listar eventos do dia para relatório:', err);
    return [];
  }
}

export interface TimeSlot {
  start: string;
  end: string;
  formattedTime: string; // ex: "09:00"
}

export interface AvailabilityResult {
  success: boolean;
  slots: TimeSlot[];
  data: string; // DD/MM/YYYY
  dataIso: string; // YYYY-MM-DD
  diaSemana: string; // ex: "Segunda-feira"
  horarioFuncionamento: string;
  blockedDay?: boolean;
  reason?: string;
  message?: string;
}

export interface SuggestedDaySlots {
  data: string; // DD/MM/YYYY
  dataIso: string; // YYYY-MM-DD
  diaSemana: string;
  horarios: string[];
}

function parseHm(hm: string, fallbackH: number, fallbackM: number): { h: number; m: number } {
  const match = hm.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { h: fallbackH, m: fallbackM };
  return { h: Number(match[1]), m: Number(match[2]) };
}

function isWeekendBlockedForDay(dayOfWeek: number, cfg: StudioScheduleConfig): string | null {
  if (dayOfWeek === 6 && !cfg.liberarSabado) {
    return 'Aos sábados o estúdio está fechado no momento.';
  }
  if (dayOfWeek === 0 && !cfg.liberarDomingo) {
    return 'Aos domingos o estúdio está fechado no momento.';
  }
  return null;
}

/**
 * Busca todos os intervalos ocupados de um dia combinando:
 * 1. Google Calendar (timeMin 00:00 -03:00 até timeMax 23:59 -03:00, singleEvents: true)
 * 2. Supabase `agendamentos` ativos (status !== 'cancelado')
 */
export interface OccupiedInterval {
  start: Date;
  end: Date;
}

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    /relation .* does not exist|could not find the table/i.test(error.message || '')
  );
}

/**
 * Consulta opcional de bloqueios manuais no Supabase (tabelas `bloqueios` ou `agenda_bloqueios`, se existirem).
 */
async function fetchSupabaseManualBlocks(
  supabase: SupabaseClient,
  timeMinIso: string,
  timeMaxIso: string
): Promise<OccupiedInterval[]> {
  for (const table of ['bloqueios', 'agenda_bloqueios'] as const) {
    const { data, error } = await supabase
      .from(table)
      .select('data_hora_inicio, data_hora_fim')
      .lt('data_hora_inicio', timeMaxIso)
      .gt('data_hora_fim', timeMinIso);

    if (!error) {
      return (data || [])
        .filter((r) => Boolean(r.data_hora_inicio && r.data_hora_fim))
        .map((r) => ({
          start: new Date(r.data_hora_inicio as string),
          end: new Date(r.data_hora_fim as string),
        }));
    }

    if (!isMissingTableError(error)) {
      console.warn(`[AGENDA] Erro ao consultar tabela ${table}:`, error.message);
      return [];
    }
  }
  return [];
}

/**
 * Fonte única de verdade para intervalos ocupados (usada por SYSTEM_PROMPT, consultarDisponibilidade e criar/reagendar):
 * 1) Supabase `agendamentos` (.neq('status', 'cancelado'))
 * 2) Supabase `bloqueios` / `agenda_bloqueios` (se existir)
 * 3) Google Calendar (`singleEvents: true`, `timeMin`/`timeMax` com `-03:00`, ignorando apenas `cancelled` e `transparent`)
 */
export async function getOccupiedIntervals(params: {
  startDateStr: string; // YYYY-MM-DD (America/Sao_Paulo)
  endDateStr?: string; // YYYY-MM-DD (padrão = startDateStr)
  excludeAgendamentoId?: string;
  excludeEventId?: string | null;
  timeoutMs?: number;
  supabaseClient?: SupabaseClient;
}): Promise<OccupiedInterval[]> {
  const calendarId = process.env.GOOGLE_CALENDAR_ID || 'mabeatystudio@gmail.com';
  const endDateStr = params.endDateStr || params.startDateStr;
  const timeMin = `${params.startDateStr}T00:00:00-03:00`;
  const timeMax = `${endDateStr}T23:59:59-03:00`;

  const calendar = getCalendarClient();
  const supabase = params.supabaseClient ?? getSupabaseServerClient();

  let sbQuery = supabase
    .from('agendamentos')
    .select('id, data_hora_inicio, data_hora_fim, status')
    .neq('status', 'cancelado')
    .lt('data_hora_inicio', timeMax)
    .gt('data_hora_fim', timeMin);

  if (params.excludeAgendamentoId) {
    sbQuery = sbQuery.neq('id', params.excludeAgendamentoId);
  }

  const [eventsResponse, sbResult, manualBlocks] = await Promise.all([
    calendar.events.list(
      {
        calendarId,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: 'startTime',
      },
      { timeout: params.timeoutMs ?? 8000 }
    ),
    sbQuery,
    fetchSupabaseManualBlocks(supabase, timeMin, timeMax),
  ]);

  if (sbResult.error) {
    throw new Error(`Erro ao consultar agendamentos no Supabase: ${sbResult.error.message}`);
  }

  const busyIntervals: OccupiedInterval[] = [...manualBlocks];

  for (const event of eventsResponse.data.items || []) {
    if (params.excludeEventId && event.id === params.excludeEventId) continue;
    if (event.status === 'cancelled' || event.transparency === 'transparent') continue;

    if (event.start?.dateTime && event.end?.dateTime) {
      busyIntervals.push({
        start: new Date(event.start.dateTime),
        end: new Date(event.end.dateTime),
      });
    } else if (event.start?.date && event.end?.date) {
      busyIntervals.push({
        start: fromZonedTime(`${event.start.date}T00:00:00`, TIMEZONE),
        end: fromZonedTime(`${event.end.date}T00:00:00`, TIMEZONE),
      });
    }
  }

  for (const row of sbResult.data || []) {
    busyIntervals.push({
      start: new Date(row.data_hora_inicio as string),
      end: new Date(row.data_hora_fim as string),
    });
  }

  return busyIntervals;
}

/**
 * Consulta horários livres reais unificando Google Calendar + Supabase + regras de fim de semana.
 */
export async function getAvailableSlots(
  targetDateStr: string, // YYYY-MM-DD
  durationMinutes: number = 60,
  options?: { excludeAgendamentoId?: string; excludeEventId?: string | null }
): Promise<AvailabilityResult> {
  const { brDate, diaSemana, dayOfWeek } = describeStudioYmd(targetDateStr, TIMEZONE);
  try {
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    if (!calendarId) {
      return {
        success: false,
        slots: [],
        data: brDate,
        dataIso: targetDateStr,
        diaSemana,
        horarioFuncionamento: '08:30 às 19:00',
        message: 'ID da Agenda não configurado.',
      };
    }

    const studioConfig = await getStudioScheduleConfig();
    const horarioFuncionamento = `${studioConfig.horarioInicio} às ${studioConfig.horarioFim}`;
    const weekendBlockMsg = isWeekendBlockedForDay(dayOfWeek, studioConfig);

    if (weekendBlockMsg) {
      return {
        success: true,
        slots: [],
        data: brDate,
        dataIso: targetDateStr,
        diaSemana,
        horarioFuncionamento: 'Fechado',
        blockedDay: true,
        reason: 'WEEKEND_BLOCKED',
        message: weekendBlockMsg,
      };
    }

    const busyIntervals = await getOccupiedIntervals({
      startDateStr: targetDateStr,
      excludeAgendamentoId: options?.excludeAgendamentoId,
      excludeEventId: options?.excludeEventId,
    });

    const startHm = parseHm(studioConfig.horarioInicio, 8, 30);
    const endHm = parseHm(studioConfig.horarioFim, 19, 0);
    const stepMinutes = studioConfig.intervaloMinutos || 30;

    const workStartUtc = fromZonedTime(
      `${targetDateStr}T${String(startHm.h).padStart(2, '0')}:${String(startHm.m).padStart(2, '0')}:00`,
      TIMEZONE
    );
    const workEndUtc = fromZonedTime(
      `${targetDateStr}T${String(endHm.h).padStart(2, '0')}:${String(endHm.m).padStart(2, '0')}:00`,
      TIMEZONE
    );

    const nowUtc = new Date();
    const slots: TimeSlot[] = [];
    let cursorUtc = new Date(workStartUtc);

    while (true) {
      const candidateEndUtc = addMinutes(cursorUtc, durationMinutes);
      if (isAfter(candidateEndUtc, workEndUtc)) break;

      if (!isBefore(cursorUtc, nowUtc)) {
        const hasConflict = busyIntervals.some(
          (busy) => isBefore(cursorUtc, busy.end) && isAfter(candidateEndUtc, busy.start)
        );
        if (!hasConflict) {
          const studioParts = getStudioDateParts(cursorUtc, TIMEZONE);
          slots.push({
            start: cursorUtc.toISOString(),
            end: candidateEndUtc.toISOString(),
            formattedTime: studioParts.timeHm,
          });
        }
      }

      cursorUtc = addMinutes(cursorUtc, stepMinutes);
    }

    return {
      success: true,
      slots,
      data: brDate,
      dataIso: targetDateStr,
      diaSemana,
      horarioFuncionamento,
      blockedDay: false,
    };
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : 'Falha ao consultar disponibilidade na agenda.';
    console.error('[GOOGLE CALENDAR] Erro em getAvailableSlots:', error);
    return {
      success: false,
      slots: [],
      data: brDate,
      dataIso: targetDateStr,
      diaSemana,
      horarioFuncionamento: '08:30 às 19:00',
      message: errMsg,
    };
  }
}

/**
 * Busca até `limit` próximos dias úteis/abertos com horários disponíveis.
 * Também verifica o dia imediatamente anterior caso ainda seja futuro (ex.: cliente pediu Sábado e Sexta ainda está livre).
 */
export async function findNextOpenDaysList(
  targetDateStr: string,
  durationMinutes: number = 60,
  limit: number = 2,
  maxDaysAhead: number = 14
): Promise<SuggestedDaySlots[]> {
  const results: SuggestedDaySlots[] = [];
  const todayIso = getStudioDateParts(new Date(), TIMEZONE).isoDate;
  const baseNoonUtc = new Date(`${targetDateStr}T15:00:00.000Z`);

  const prevDate = new Date(baseNoonUtc.getTime() - 24 * 60 * 60 * 1000);
  const prevIso = getStudioDateParts(prevDate, TIMEZONE).isoDate;
  if (prevIso >= todayIso) {
    const prevAvail = await getAvailableSlots(prevIso, durationMinutes);
    if (prevAvail.success && !prevAvail.blockedDay && prevAvail.slots.length > 0) {
      results.push({
        data: prevAvail.data,
        dataIso: prevAvail.dataIso,
        diaSemana: prevAvail.diaSemana,
        horarios: prevAvail.slots.slice(0, 4).map((s) => s.formattedTime),
      });
    }
  }

  for (let offset = 1; offset <= maxDaysAhead && results.length < limit; offset++) {
    const nextDate = new Date(baseNoonUtc.getTime() + offset * 24 * 60 * 60 * 1000);
    const nextIso = getStudioDateParts(nextDate, TIMEZONE).isoDate;
    const avail = await getAvailableSlots(nextIso, durationMinutes);
    if (avail.success && !avail.blockedDay && avail.slots.length > 0) {
      results.push({
        data: avail.data,
        dataIso: avail.dataIso,
        diaSemana: avail.diaSemana,
        horarios: avail.slots.slice(0, 4).map((s) => s.formattedTime),
      });
    }
  }
  return results;
}

/**
 * Busca o próximo dia útil/aberto com horários disponíveis a partir de `fromDateStr`.
 */
export async function findNextAvailableDaySlots(
  fromDateStr: string,
  durationMinutes: number = 60,
  maxDaysAhead: number = 14
): Promise<SuggestedDaySlots | null> {
  const baseNoonUtc = new Date(`${fromDateStr}T15:00:00.000Z`);
  for (let offset = 1; offset <= maxDaysAhead; offset++) {
    const nextDate = new Date(baseNoonUtc.getTime() + offset * 24 * 60 * 60 * 1000);
    const nextIso = getStudioDateParts(nextDate, TIMEZONE).isoDate;
    const avail = await getAvailableSlots(nextIso, durationMinutes);
    if (avail.success && !avail.blockedDay && avail.slots.length > 0) {
      return {
        data: avail.data,
        dataIso: avail.dataIso,
        diaSemana: avail.diaSemana,
        horarios: avail.slots.slice(0, 4).map((s) => s.formattedTime),
      };
    }
  }
  return null;
}

/**
 * Trava Dupla: revalida em tempo real antes de gravar/alterar no Google Calendar + Supabase.
 */
async function validateSlotBeforeWrite(params: {
  startDateTime: Date;
  durationMinutes: number;
  excludeAgendamentoId?: string;
  excludeEventId?: string | null;
}): Promise<
  | { ok: true }
  | { ok: false; motivo: 'HORARIO_OCUPADO' | 'DIA_FECHADO' | 'FORA_EXPEDIENTE'; error: string; sugestoes: SuggestedDaySlots | null }
> {
  const startParts = getStudioDateParts(params.startDateTime, TIMEZONE);
  const avail = await getAvailableSlots(startParts.isoDate, params.durationMinutes, {
    excludeAgendamentoId: params.excludeAgendamentoId,
    excludeEventId: params.excludeEventId,
  });

  if (!avail.success) {
    throw new Error(avail.message || 'Falha ao revalidar agenda.');
  }

  if (avail.blockedDay) {
    const nextDay = await findNextAvailableDaySlots(startParts.isoDate, params.durationMinutes);
    return {
      ok: false,
      motivo: 'DIA_FECHADO',
      error: avail.message || 'Este dia está fechado no momento.',
      sugestoes: nextDay,
    };
  }

  const slotFree = avail.slots.some((s) => new Date(s.start).getTime() === params.startDateTime.getTime());
  if (!slotFree) {
    // Tenta também checar se o intervalo específico colide com alguma janela fora da grade de 30m
    const busyIntervals = await getOccupiedIntervals({
      startDateStr: startParts.isoDate,
      excludeAgendamentoId: params.excludeAgendamentoId,
      excludeEventId: params.excludeEventId,
    });
    const endDateTime = addMinutes(params.startDateTime, params.durationMinutes);
    const hasCollision = busyIntervals.some(
      (b) => isBefore(params.startDateTime, b.end) && isAfter(endDateTime, b.start)
    );

    const sameDaySugestoes: SuggestedDaySlots | null =
      avail.slots.length > 0
        ? {
            data: avail.data,
            dataIso: avail.dataIso,
            diaSemana: avail.diaSemana,
            horarios: avail.slots.slice(0, 4).map((s) => s.formattedTime),
          }
        : await findNextAvailableDaySlots(startParts.isoDate, params.durationMinutes);

    return {
      ok: false,
      motivo: hasCollision || avail.slots.length > 0 ? 'HORARIO_OCUPADO' : 'FORA_EXPEDIENTE',
      error: 'Esse horário não está disponível na agenda.',
      sugestoes: sameDaySugestoes,
    };
  }

  return { ok: true };
}

/**
 * Cria agendamento sincronizado no Google Calendar e persiste no Supabase (com Trava Dupla).
 */
export async function createAppointmentEvent(params: {
  clienteNome: string;
  clienteTelefone: string;
  servicoNome: string;
  dataHoraInicioIso: string;
  duracaoMinutos: number;
  observacoes?: string;
}): Promise<{
  success: boolean;
  motivo?: 'HORARIO_OCUPADO' | 'DIA_FECHADO' | 'FORA_EXPEDIENTE' | 'ERRO_VALIDACAO' | 'ERRO_INTERNO';
  sugestoes?: SuggestedDaySlots | null;
  eventId?: string;
  agendamentoId?: string;
  error?: string;
}> {
  try {
    const calendar = getCalendarClient();
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    const supabase = getSupabaseServerClient();

    const startDateTime = new Date(params.dataHoraInicioIso);
    if (Number.isNaN(startDateTime.getTime())) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Data/hora de início inválida.' };
    }

    const { data: listaServicos } = await supabase
      .from('servicos')
      .select('id, nome, slug, duracao_minutos');

    const normalizar = (t: string) =>
      t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const desejado = normalizar(params.servicoNome);
    const servicos = listaServicos || [];

    let servico = servicos.find((sv) => normalizar(sv.nome) === desejado || sv.slug === desejado);
    if (!servico) {
      const parciais = servicos.filter(
        (sv) => normalizar(sv.nome).includes(desejado) || desejado.includes(normalizar(sv.nome))
      );
      if (parciais.length === 1) servico = parciais[0];
    }
    if (!servico) {
      return {
        success: false,
        motivo: 'ERRO_VALIDACAO',
        error: `Serviço "${params.servicoNome}" não identificado com exatidão.`,
      };
    }

    const duracaoMinutos = servico.duracao_minutos;
    const endDateTime = addMinutes(startDateTime, duracaoMinutos);

    // TRAVA DUPLA: revalida em tempo real Google Calendar + Supabase + fim de semana antes de gravar
    const check = await validateSlotBeforeWrite({
      startDateTime,
      durationMinutes: duracaoMinutos,
    });
    if (!check.ok) {
      return {
        success: false,
        motivo: check.motivo,
        error: check.error,
        sugestoes: check.sugestoes,
      };
    }

    // Obter ou cadastrar cliente no Supabase (busca multi-formato 8, 12 e 13 dígitos; novo cadastro em 13 dígitos)
    let clienteId: string;
    const phoneVariants = getPhoneSearchVariants(params.clienteTelefone);
    const { data: clienteExistente } = phoneVariants.last8.length >= 8
      ? await supabase
          .from('clientes')
          .select('id, nome')
          .or(phoneVariants.orFilter)
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle()
      : await supabase
          .from('clientes')
          .select('id, nome')
          .eq('telefone', params.clienteTelefone)
          .maybeSingle();

    if (clienteExistente) {
      clienteId = clienteExistente.id;
      if (params.clienteNome && params.clienteNome.trim().length >= 2 && clienteExistente.nome !== params.clienteNome.trim()) {
        await supabase.from('clientes').update({ nome: params.clienteNome.trim() }).eq('id', clienteId);
      }
    } else {
      const normalizedPhone = phoneVariants.last8.length >= 8 ? phoneVariants.phone13 : params.clienteTelefone;
      const { data: novoCliente, error: errCliente } = await supabase
        .from('clientes')
        .insert({
          telefone: normalizedPhone,
          nome: params.clienteNome.trim(),
        })
        .select('id')
        .single();

      if (errCliente || !novoCliente) {
        throw new Error(`Erro ao cadastrar cliente: ${errCliente?.message}`);
      }
      clienteId = novoCliente.id;
    }

    const eventDescription = [
      `Procedimento: ${servico.nome}`,
      `Cliente: ${params.clienteNome.trim()}`,
      `Telefone/WhatsApp: ${params.clienteTelefone}`,
      `Local: ${STUDIO_CONFIG.name} (${STUDIO_CONFIG.city}/RS)`,
      params.observacoes ? `Observações: ${params.observacoes}` : '',
      `Agendado via: Dorothy IA (Marks AI)`,
    ]
      .filter(Boolean)
      .join('\n');

    const calendarResponse = await calendar.events.insert({
      calendarId,
      requestBody: {
        summary: `MA Studio: ${servico.nome} - ${params.clienteNome.trim()}`,
        description: eventDescription,
        location: `${STUDIO_CONFIG.name}, ${STUDIO_CONFIG.address}`,
        start: { dateTime: startDateTime.toISOString(), timeZone: TIMEZONE },
        end: { dateTime: endDateTime.toISOString(), timeZone: TIMEZONE },
      },
    });

    const googleEventId = calendarResponse.data.id || null;

    const { data: agendamento, error: errAgendamento } = await supabase
      .from('agendamentos')
      .insert({
        cliente_id: clienteId,
        servico_id: servico.id,
        google_event_id: googleEventId,
        data_hora_inicio: startDateTime.toISOString(),
        data_hora_fim: endDateTime.toISOString(),
        status: 'confirmado',
        observacoes: params.observacoes,
      })
      .select('id')
      .single();

    if (errAgendamento || !agendamento) {
      if (googleEventId && calendarId) {
        try {
          await calendar.events.delete({ calendarId, eventId: googleEventId });
        } catch (rollbackErr) {
          console.error('Falha ao desfazer evento do Google Calendar após erro no banco:', rollbackErr);
        }
      }

      // Concorrência detectada pela constraint GIST (Migration 002)
      if (errAgendamento?.code === '23P01' || /exclusion|agendamentos_sem_sobreposicao/i.test(errAgendamento?.message || '')) {
        const fallbackCheck = await validateSlotBeforeWrite({ startDateTime, durationMinutes: duracaoMinutos });
        return {
          success: false,
          motivo: 'HORARIO_OCUPADO',
          error: 'Esse horário acabou de ser ocupado.',
          sugestoes: !fallbackCheck.ok ? fallbackCheck.sugestoes : null,
        };
      }

      throw new Error(`Erro ao salvar agendamento no banco: ${errAgendamento?.message}`);
    }

    return {
      success: true,
      eventId: googleEventId || undefined,
      agendamentoId: agendamento.id,
    };
  } catch (error: unknown) {
    console.error('Erro em createAppointmentEvent:', error);
    return {
      success: false,
      motivo: 'ERRO_INTERNO',
      error: error instanceof Error ? error.message : 'Falha ao agendar compromisso.',
    };
  }
}

/**
 * Edita Nome, Telefone, Serviço e/ou Data/Horário de um agendamento existente no Supabase e no Google Calendar.
 */
export async function updateAppointmentEvent(params: {
  agendamentoId: string;
  novoNomeCliente?: string;
  novoTelefone?: string;
  novoServicoNome?: string;
  novaDataHoraInicioIso?: string;
}): Promise<{
  success: boolean;
  motivo?: 'HORARIO_OCUPADO' | 'DIA_FECHADO' | 'FORA_EXPEDIENTE' | 'ERRO_VALIDACAO' | 'ERRO_INTERNO';
  sugestoes?: SuggestedDaySlots | null;
  clienteNome?: string;
  clienteTelefone?: string;
  servicoNome?: string;
  dataHoraInicio?: string;
  dataHoraFim?: string;
  error?: string;
}> {
  try {
    const supabase = getSupabaseServerClient();
    const calendar = getCalendarClient();
    const calendarId = process.env.GOOGLE_CALENDAR_ID;

    const { data: ag, error: fetchErr } = await supabase
      .from('agendamentos')
      .select(
        'id, cliente_id, servico_id, google_event_id, data_hora_inicio, data_hora_fim, observacoes, clientes(id, nome, telefone), servicos(id, nome, duracao_minutos)'
      )
      .eq('id', params.agendamentoId)
      .single();

    if (fetchErr || !ag) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Agendamento não encontrado.' };
    }

    const clienteRel = Array.isArray(ag.clientes) ? ag.clientes[0] : ag.clientes;
    const servicoRel = Array.isArray(ag.servicos) ? ag.servicos[0] : ag.servicos;

    const finalNome = params.novoNomeCliente?.trim() || (clienteRel?.nome as string) || 'Cliente';
    const cleanPhone = params.novoTelefone ? params.novoTelefone.replace(/\D/g, '') : '';
    const finalTelefone = cleanPhone.length >= 8 ? cleanPhone : (clienteRel?.telefone as string);

    let finalServicoId = ag.servico_id as string;
    let finalServicoNome = (servicoRel?.nome as string) || 'Procedimento';
    let finalDuracao = Number(servicoRel?.duracao_minutos) || 60;

    if (params.novoServicoNome?.trim()) {
      const { data: listaServicos } = await supabase
        .from('servicos')
        .select('id, nome, slug, duracao_minutos');
      const normalizar = (t: string) =>
        t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
      const desejado = normalizar(params.novoServicoNome);
      const servicos = listaServicos || [];
      let match = servicos.find((sv) => normalizar(sv.nome) === desejado || sv.slug === desejado);
      if (!match) {
        const parciais = servicos.filter(
          (sv) => normalizar(sv.nome).includes(desejado) || desejado.includes(normalizar(sv.nome))
        );
        if (parciais.length === 1) match = parciais[0];
      }
      if (!match) {
        return { success: false, motivo: 'ERRO_VALIDACAO', error: `Serviço "${params.novoServicoNome}" não encontrado.` };
      }
      finalServicoId = match.id;
      finalServicoNome = match.nome;
      finalDuracao = match.duracao_minutos;
    }

    const originalStart = new Date(ag.data_hora_inicio as string);
    let startDateTime = originalStart;
    if (params.novaDataHoraInicioIso) {
      const parsedNewStart = new Date(params.novaDataHoraInicioIso);
      if (Number.isNaN(parsedNewStart.getTime())) {
        return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Nova data/horário inválidos.' };
      }
      startDateTime = parsedNewStart;
    }

    const startChanged = startDateTime.getTime() !== originalStart.getTime();
    const serviceChanged = finalServicoId !== ag.servico_id;
    const newEndDateTime = addMinutes(startDateTime, finalDuracao);

    // Se mudou data/horário ou serviço, revalida disponibilidade real sem conflitar consigo mesmo
    if (startChanged || serviceChanged) {
      const check = await validateSlotBeforeWrite({
        startDateTime,
        durationMinutes: finalDuracao,
        excludeAgendamentoId: ag.id,
        excludeEventId: ag.google_event_id,
      });
      if (!check.ok) {
        return {
          success: false,
          motivo: check.motivo,
          error: check.error,
          sugestoes: check.sugestoes,
        };
      }
    }

    // Atualiza ou vincula cliente no Supabase
    let finalClienteId = ag.cliente_id as string;
    if (finalTelefone !== clienteRel?.telefone) {
      const updVariants = getPhoneSearchVariants(finalTelefone);
      const { data: existingByPhone } = updVariants.last8.length >= 8
        ? await supabase
            .from('clientes')
            .select('id')
            .or(updVariants.orFilter)
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle()
        : await supabase
            .from('clientes')
            .select('id')
            .eq('telefone', finalTelefone)
            .maybeSingle();

      if (existingByPhone) {
        finalClienteId = existingByPhone.id;
        await supabase.from('clientes').update({ nome: finalNome }).eq('id', finalClienteId);
      } else {
        const normalizedNewPhone = updVariants.last8.length >= 8 ? updVariants.phone13 : finalTelefone;
        const { data: createdClient, error: cErr } = await supabase
          .from('clientes')
          .insert({ telefone: normalizedNewPhone, nome: finalNome })
          .select('id')
          .single();
        if (cErr || !createdClient) throw new Error(cErr?.message || 'Erro ao atualizar telefone do cliente.');
        finalClienteId = createdClient.id;
      }
    } else if (finalNome !== clienteRel?.nome) {
      await supabase.from('clientes').update({ nome: finalNome }).eq('id', finalClienteId);
    }

    // Atualiza agendamento no Supabase
    const { error: updErr } = await supabase
      .from('agendamentos')
      .update({
        cliente_id: finalClienteId,
        servico_id: finalServicoId,
        data_hora_inicio: startDateTime.toISOString(),
        data_hora_fim: newEndDateTime.toISOString(),
        ...(startChanged ? { lembrete_24h_enviado: false, lembrete_2h_enviado: false } : {}),
      })
      .eq('id', ag.id);

    if (updErr) {
      if (updErr.code === '23P01' || /exclusion|agendamentos_sem_sobreposicao/i.test(updErr.message || '')) {
        return { success: false, motivo: 'HORARIO_OCUPADO', error: 'Esse horário já está ocupado.' };
      }
      throw new Error(updErr.message);
    }

    // Sincroniza título, descrição e horário no Google Calendar (events.patch usando google_event_id)
    if (ag.google_event_id && calendarId) {
      const eventDescription = [
        `Procedimento: ${finalServicoNome}`,
        `Cliente: ${finalNome}`,
        `Telefone/WhatsApp: ${finalTelefone}`,
        `Local: ${STUDIO_CONFIG.name} (${STUDIO_CONFIG.city}/RS)`,
        ag.observacoes ? `Observações: ${ag.observacoes}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      try {
        await calendar.events.patch({
          calendarId,
          eventId: ag.google_event_id,
          requestBody: {
            summary: `MA Studio: ${finalServicoNome} - ${finalNome}`,
            description: eventDescription,
            start: { dateTime: startDateTime.toISOString(), timeZone: TIMEZONE },
            end: { dateTime: newEndDateTime.toISOString(), timeZone: TIMEZONE },
          },
        });
      } catch (calErr) {
        console.warn('Aviso ao sincronizar patch no Google Calendar:', calErr);
      }
    }

    return {
      success: true,
      clienteNome: finalNome,
      clienteTelefone: finalTelefone,
      servicoNome: finalServicoNome,
      dataHoraInicio: startDateTime.toISOString(),
      dataHoraFim: newEndDateTime.toISOString(),
    };
  } catch (error: unknown) {
    console.error('Erro em updateAppointmentEvent:', error);
    return {
      success: false,
      motivo: 'ERRO_INTERNO',
      error: error instanceof Error ? error.message : 'Falha ao atualizar dados do agendamento.',
    };
  }
}

/**
 * Reagenda compromisso no Google Calendar e atualiza Supabase (revalidando disponibilidade real).
 */
export async function rescheduleAppointmentEvent(params: {
  agendamentoId: string;
  novaDataHoraInicioIso: string;
  duracaoMinutos?: number;
}): Promise<{
  success: boolean;
  motivo?: 'HORARIO_OCUPADO' | 'DIA_FECHADO' | 'FORA_EXPEDIENTE' | 'ERRO_VALIDACAO' | 'ERRO_INTERNO';
  sugestoes?: SuggestedDaySlots | null;
  error?: string;
}> {
  try {
    const calendar = getCalendarClient();
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    const supabase = getSupabaseServerClient();

    const { data: agendamento } = await supabase
      .from('agendamentos')
      .select('id, google_event_id, servicos(duracao_minutos)')
      .eq('id', params.agendamentoId)
      .single();

    if (!agendamento) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Agendamento não encontrado no banco.' };
    }

    const servicoRel = Array.isArray(agendamento.servicos) ? agendamento.servicos[0] : agendamento.servicos;
    const duracaoReal = Number(servicoRel?.duracao_minutos) || params.duracaoMinutos || 60;
    const startDateTime = new Date(params.novaDataHoraInicioIso);
    if (Number.isNaN(startDateTime.getTime())) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Nova data/hora inválida.' };
    }
    const endDateTime = addMinutes(startDateTime, duracaoReal);

    const check = await validateSlotBeforeWrite({
      startDateTime,
      durationMinutes: duracaoReal,
      excludeAgendamentoId: agendamento.id,
      excludeEventId: agendamento.google_event_id,
    });
    if (!check.ok) {
      return {
        success: false,
        motivo: check.motivo,
        error: check.error,
        sugestoes: check.sugestoes,
      };
    }

    if (agendamento.google_event_id && calendarId) {
      await calendar.events.patch({
        calendarId,
        eventId: agendamento.google_event_id,
        requestBody: {
          start: { dateTime: startDateTime.toISOString(), timeZone: TIMEZONE },
          end: { dateTime: endDateTime.toISOString(), timeZone: TIMEZONE },
        },
      });
    }

    const { error: updErr } = await supabase
      .from('agendamentos')
      .update({
        data_hora_inicio: startDateTime.toISOString(),
        data_hora_fim: endDateTime.toISOString(),
        status: 'confirmado',
        lembrete_24h_enviado: false,
        lembrete_2h_enviado: false,
      })
      .eq('id', params.agendamentoId);

    if (updErr) {
      if (updErr.code === '23P01' || /exclusion|agendamentos_sem_sobreposicao/i.test(updErr.message || '')) {
        return {
          success: false,
          motivo: 'HORARIO_OCUPADO',
          error: 'O novo horário acabou de ser ocupado.',
          sugestoes: null,
        };
      }
      throw new Error(updErr.message);
    }

    return { success: true };
  } catch (error: unknown) {
    console.error('Erro em rescheduleAppointmentEvent:', error);
    return {
      success: false,
      motivo: 'ERRO_INTERNO',
      error: error instanceof Error ? error.message : 'Falha ao reagendar.',
    };
  }
}

/**
 * Cancela compromisso e remove evento na agenda
 */
export async function cancelAppointmentEvent(params: {
  agendamentoId: string;
  motivo?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const calendar = getCalendarClient();
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    const supabase = getSupabaseServerClient();

    const { data: agendamento } = await supabase
      .from('agendamentos')
      .select('google_event_id')
      .eq('id', params.agendamentoId)
      .single();

    if (agendamento?.google_event_id && calendarId) {
      try {
        await calendar.events.delete({
          calendarId,
          eventId: agendamento.google_event_id,
        });
      } catch (err) {
        console.warn('Aviso: evento já não existia no Google Calendar ou falha na exclusão:', err);
      }
    }

    const { error: updErr } = await supabase
      .from('agendamentos')
      .update({
        status: 'cancelado',
        observacoes: params.motivo ? `Cancelado. Motivo: ${params.motivo}` : 'Cancelado pelo cliente/sistema',
      })
      .eq('id', params.agendamentoId);

    if (updErr) throw new Error(updErr.message);

    return { success: true };
  } catch (error: unknown) {
    console.error('Erro em cancelAppointmentEvent:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Falha ao cancelar.',
    };
  }
}
