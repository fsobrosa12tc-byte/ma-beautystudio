import { google, calendar_v3 } from 'googleapis';
import type { SupabaseClient } from '@supabase/supabase-js';
import { addMinutes, isAfter, isBefore } from 'date-fns';
import { fromZonedTime } from 'date-fns-tz';
import { getSupabaseServerClient } from './supabase';
import { STUDIO_CONFIG } from './constants';
import { describeStudioYmd, getStudioDateParts } from './date-anchor';
import { withLock } from './dorothy-queue';
import { describeError, logError } from './log-safe';
import { findCatalogService } from './services-catalog';
import { getStudioScheduleConfig, type StudioScheduleConfig } from './studio-config';
import { getPhoneSearchVariants } from './whatsapp-phone';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const CALENDAR_WRITE_TIMEOUT_MS = 8_000;
const AGENDA_LOCK_WAIT_MS = 10_000;

export function getCalendarId(): string {
  return process.env.GOOGLE_CALENDAR_ID || 'mabeatystudio@gmail.com';
}

/**
 * Cria cliente autenticado com Google Service Account para manipulação da Agenda
 */
export function getCalendarClient(): calendar_v3.Calendar {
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
 * Devolve null quando o Google não responde, para ninguém confundir falha com "agenda vazia".
 */
export async function listCalendarDayEvents(
  timeMin: string,
  timeMax: string,
  timeoutMs: number = 5000
): Promise<CalendarDayEventItem[] | null> {
  const calendarId = getCalendarId();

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
    logError('[GOOGLE CALENDAR] Erro ao listar eventos do dia para relatório:', err);
    return null;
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
      logError(`[AGENDA] Erro ao consultar tabela ${table}:`, error);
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
  const calendarId = getCalendarId();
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
        maxResults: 2500,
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

/** Horários livres de um dia, já respeitando expediente, duração do serviço e intervalos ocupados. */
export function computeFreeSlots(params: {
  isoDate: string;
  durationMinutes: number;
  config: StudioScheduleConfig;
  busyIntervals: OccupiedInterval[];
  now?: Date;
}): TimeSlot[] {
  const { isoDate, durationMinutes, config, busyIntervals } = params;
  const now = params.now ?? new Date();
  const start = parseHm(config.horarioInicio, 8, 30);
  const end = parseHm(config.horarioFim, 19, 0);
  const hm = (t: { h: number; m: number }) => `${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}`;
  const workEnd = fromZonedTime(`${isoDate}T${hm(end)}:00`, TIMEZONE);

  const slots: TimeSlot[] = [];
  let cursor = fromZonedTime(`${isoDate}T${hm(start)}:00`, TIMEZONE);
  while (true) {
    const slotStart = cursor;
    const slotEnd = addMinutes(slotStart, durationMinutes);
    if (isAfter(slotEnd, workEnd)) break;
    const conflict = busyIntervals.some((b) => isBefore(slotStart, b.end) && isAfter(slotEnd, b.start));
    if (!isBefore(slotStart, now) && !conflict) {
      slots.push({
        start: slotStart.toISOString(),
        end: slotEnd.toISOString(),
        formattedTime: getStudioDateParts(slotStart, TIMEZONE).timeHm,
      });
    }
    cursor = addMinutes(cursor, config.intervaloMinutos || 30);
  }
  return slots;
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
  const base = { slots: [] as TimeSlot[], data: brDate, dataIso: targetDateStr, diaSemana };
  try {
    const config = await getStudioScheduleConfig();
    const weekendBlockMsg = isWeekendBlockedForDay(dayOfWeek, config);
    if (weekendBlockMsg) {
      return {
        ...base,
        success: true,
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

    return {
      ...base,
      success: true,
      slots: computeFreeSlots({ isoDate: targetDateStr, durationMinutes, config, busyIntervals }),
      horarioFuncionamento: `${config.horarioInicio} às ${config.horarioFim}`,
      blockedDay: false,
    };
  } catch (error: unknown) {
    logError('[GOOGLE CALENDAR] Erro em getAvailableSlots:', error);
    return { ...base, success: false, horarioFuncionamento: '', message: 'Falha ao consultar a agenda.' };
  }
}

function addDaysYmd(dateYmd: string, days: number): string {
  const noon = new Date(`${dateYmd}T15:00:00.000Z`);
  return getStudioDateParts(new Date(noon.getTime() + days * 24 * 60 * 60 * 1000), TIMEZONE).isoDate;
}

/**
 * Até `limit` dias abertos com horários livres perto da data pedida, começando pelo dia anterior
 * (se ainda for futuro). Faz uma única consulta à agenda para o período inteiro.
 */
export async function findNextOpenDaysList(
  targetDateStr: string,
  durationMinutes: number = 60,
  limit: number = 2,
  maxDaysAhead: number = 14
): Promise<SuggestedDaySlots[]> {
  const todayIso = getStudioDateParts(new Date(), TIMEZONE).isoDate;
  const candidates = [addDaysYmd(targetDateStr, -1)];
  for (let offset = 1; offset <= maxDaysAhead; offset++) candidates.push(addDaysYmd(targetDateStr, offset));
  const days = candidates.filter((d) => d >= todayIso);
  if (days.length === 0) return [];

  const [config, busyIntervals] = await Promise.all([
    getStudioScheduleConfig(),
    getOccupiedIntervals({ startDateStr: days[0], endDateStr: days[days.length - 1] }),
  ]);

  const results: SuggestedDaySlots[] = [];
  for (const isoDate of days) {
    const { brDate, diaSemana, dayOfWeek } = describeStudioYmd(isoDate, TIMEZONE);
    if (isWeekendBlockedForDay(dayOfWeek, config)) continue;
    const slots = computeFreeSlots({ isoDate, durationMinutes, config, busyIntervals });
    if (slots.length === 0) continue;
    results.push({
      data: brDate,
      dataIso: isoDate,
      diaSemana,
      horarios: slots.slice(0, 4).map((s) => s.formattedTime),
    });
    if (results.length >= limit) break;
  }
  return results;
}

export type BookingFailureReason =
  | 'HORARIO_OCUPADO'
  | 'DIA_FECHADO'
  | 'FORA_EXPEDIENTE'
  | 'ERRO_VALIDACAO'
  | 'ERRO_INTERNO';

/**
 * Trava Dupla: revalida em tempo real antes de gravar/alterar no Google Calendar + Supabase.
 */
async function validateSlotBeforeWrite(params: {
  startDateTime: Date;
  durationMinutes: number;
  excludeAgendamentoId?: string;
  excludeEventId?: string | null;
}): Promise<
  { ok: true } | { ok: false; motivo: BookingFailureReason; error: string; sugestoes: SuggestedDaySlots | null }
> {
  const { isoDate } = getStudioDateParts(params.startDateTime, TIMEZONE);
  const avail = await getAvailableSlots(isoDate, params.durationMinutes, {
    excludeAgendamentoId: params.excludeAgendamentoId,
    excludeEventId: params.excludeEventId,
  });
  if (!avail.success) throw new Error(avail.message || 'Falha ao revalidar agenda.');

  if (avail.slots.some((s) => new Date(s.start).getTime() === params.startDateTime.getTime())) return { ok: true };

  if (avail.blockedDay || avail.slots.length === 0) {
    const [proximo] = await findNextOpenDaysList(isoDate, params.durationMinutes, 1);
    return {
      ok: false,
      motivo: avail.blockedDay ? 'DIA_FECHADO' : 'HORARIO_OCUPADO',
      error: avail.message || 'Esse horário não está disponível na agenda.',
      sugestoes: proximo ?? null,
    };
  }

  const isGridTime = computeFreeSlots({
    isoDate,
    durationMinutes: params.durationMinutes,
    config: await getStudioScheduleConfig(),
    busyIntervals: [],
  }).some((s) => new Date(s.start).getTime() === params.startDateTime.getTime());

  return {
    ok: false,
    motivo: isGridTime ? 'HORARIO_OCUPADO' : 'FORA_EXPEDIENTE',
    error: 'Esse horário não está disponível na agenda.',
    sugestoes: {
      data: avail.data,
      dataIso: avail.dataIso,
      diaSemana: avail.diaSemana,
      horarios: avail.slots.slice(0, 4).map((s) => s.formattedTime),
    },
  };
}

/** Serializa as gravações: duas clientes (site e WhatsApp) nunca validam o mesmo horário ao mesmo tempo. */
async function withAgendaLock<T>(supabase: SupabaseClient, fn: () => Promise<T>): Promise<T> {
  const outcome = await withLock(supabase, 'agenda', AGENDA_LOCK_WAIT_MS, fn);
  if (!outcome.executed) throw new Error('Agenda ocupada com outra gravação.');
  return outcome.result;
}

function isOverlapError(error: { code?: string; message?: string }): boolean {
  return error.code === '23P01' || /exclusion|agendamentos_sem_sobreposicao/i.test(error.message || '');
}

/** O evento não existe mais no Google (apagado à mão): não há o que sincronizar. */
function isEventGone(error: unknown): boolean {
  const e = error as { code?: number | string; status?: number };
  return [404, 410].includes(Number(e?.status ?? e?.code));
}

function buildEventBody(params: {
  servicoNome: string;
  clienteNome: string;
  clienteTelefone: string;
  start: Date;
  end: Date;
  observacoes?: string | null;
}): calendar_v3.Schema$Event {
  return {
    summary: `MA Studio: ${params.servicoNome} - ${params.clienteNome}`,
    description: [
      `Procedimento: ${params.servicoNome}`,
      `Cliente: ${params.clienteNome}`,
      `Telefone/WhatsApp: ${params.clienteTelefone}`,
      `Local: ${STUDIO_CONFIG.name} (${STUDIO_CONFIG.city}/RS)`,
      params.observacoes ? `Observações: ${params.observacoes}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    location: `${STUDIO_CONFIG.name}, ${STUDIO_CONFIG.address}`,
    start: { dateTime: params.start.toISOString(), timeZone: TIMEZONE },
    end: { dateTime: params.end.toISOString(), timeZone: TIMEZONE },
  };
}

async function loadServices(supabase: SupabaseClient) {
  const { data, error } = await supabase.from('servicos').select('id, nome, slug, duracao_minutos');
  if (error) throw new Error(`Erro ao carregar serviços: ${error.message}`);
  return (data || []) as Array<{ id: string; nome: string; slug: string; duracao_minutos: number }>;
}

async function findClientByPhone(supabase: SupabaseClient, telefone: string) {
  const variants = getPhoneSearchVariants(telefone);
  if (!variants.orFilter) throw new Error('Telefone inválido.');
  const { data, error } = await supabase
    .from('clientes')
    .select('id, nome')
    .or(variants.orFilter)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Erro ao buscar cliente: ${error.message}`);
  return { existing: data as { id: string; nome: string } | null, canonical: variants.canonical };
}

async function insertClient(supabase: SupabaseClient, telefone: string, nome: string): Promise<string> {
  const { data, error } = await supabase.from('clientes').insert({ telefone, nome }).select('id').single();
  if (error || !data) throw new Error(`Erro ao cadastrar cliente: ${error?.message}`);
  return data.id as string;
}

export interface CreateAppointmentResult {
  success: boolean;
  motivo?: BookingFailureReason;
  sugestoes?: SuggestedDaySlots | null;
  eventId?: string;
  agendamentoId?: string;
  error?: string;
}

/**
 * Cria agendamento sincronizado no Google Calendar e persiste no Supabase (com Trava Dupla).
 */
export async function createAppointmentEvent(params: {
  clienteNome: string;
  clienteTelefone: string;
  servicoNome: string;
  dataHoraInicioIso: string;
  observacoes?: string;
  /** false no site: o telefone não foi comprovado, então o cadastro existente não é renomeado. */
  telefoneVerificado: boolean;
}): Promise<CreateAppointmentResult> {
  try {
    const supabase = getSupabaseServerClient();
    const start = new Date(params.dataHoraInicioIso);
    const clienteNome = params.clienteNome.trim();
    if (Number.isNaN(start.getTime())) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Data/hora de início inválida.' };
    }
    if (!getPhoneSearchVariants(params.clienteTelefone).orFilter) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Telefone inválido. Informe o número com DDD.' };
    }

    const servico = findCatalogService(await loadServices(supabase), params.servicoNome);
    if (!servico) {
      return { success: false, motivo: 'ERRO_VALIDACAO', error: `Serviço "${params.servicoNome}" não identificado.` };
    }
    const end = addMinutes(start, servico.duracao_minutos);

    return await withAgendaLock(supabase, async (): Promise<CreateAppointmentResult> => {
      const check = await validateSlotBeforeWrite({ startDateTime: start, durationMinutes: servico.duracao_minutos });
      if (!check.ok) return { success: false, motivo: check.motivo, error: check.error, sugestoes: check.sugestoes };

      const { existing, canonical } = await findClientByPhone(supabase, params.clienteTelefone);
      let observacoes = params.observacoes?.trim() || null;
      if (existing && existing.nome !== clienteNome) {
        if (params.telefoneVerificado) {
          await supabase.from('clientes').update({ nome: clienteNome }).eq('id', existing.id);
        } else {
          observacoes = [`Nome informado no site: ${clienteNome}`, observacoes].filter(Boolean).join(' | ');
        }
      }
      const clienteId = existing?.id ?? (await insertClient(supabase, canonical, clienteNome));

      const calendar = getCalendarClient();
      const calendarId = getCalendarId();
      const created = await calendar.events.insert(
        {
          calendarId,
          requestBody: buildEventBody({
            servicoNome: servico.nome,
            clienteNome,
            clienteTelefone: canonical,
            start,
            end,
            observacoes,
          }),
        },
        { timeout: CALENDAR_WRITE_TIMEOUT_MS }
      );
      const eventId = created.data.id || null;

      const { data: agendamento, error } = await supabase
        .from('agendamentos')
        .insert({
          cliente_id: clienteId,
          servico_id: servico.id,
          google_event_id: eventId,
          data_hora_inicio: start.toISOString(),
          data_hora_fim: end.toISOString(),
          status: 'confirmado',
          observacoes,
        })
        .select('id')
        .single();

      if (error || !agendamento) {
        if (eventId) {
          await calendar.events
            .delete({ calendarId, eventId }, { timeout: CALENDAR_WRITE_TIMEOUT_MS })
            .catch((err: unknown) => logError('[AGENDA] Evento órfão no Google após erro no banco:', err));
        }
        if (error && isOverlapError(error)) {
          const [proximo] = await findNextOpenDaysList(
            getStudioDateParts(start, TIMEZONE).isoDate,
            servico.duracao_minutos,
            1
          );
          return {
            success: false,
            motivo: 'HORARIO_OCUPADO',
            error: 'Esse horário acabou de ser ocupado.',
            sugestoes: proximo ?? null,
          };
        }
        throw new Error(`Erro ao salvar agendamento no banco: ${error?.message}`);
      }

      return { success: true, eventId: eventId || undefined, agendamentoId: agendamento.id as string };
    });
  } catch (error: unknown) {
    logError('[AGENDA] Erro em createAppointmentEvent:', error);
    return { success: false, motivo: 'ERRO_INTERNO', error: describeError(error) };
  }
}

export interface UpdateAppointmentResult {
  success: boolean;
  motivo?: BookingFailureReason;
  sugestoes?: SuggestedDaySlots | null;
  clienteNome?: string;
  clienteTelefone?: string;
  servicoNome?: string;
  dataHoraInicio?: string;
  dataHoraFim?: string;
  error?: string;
}

/**
 * Edita Nome, Telefone, Serviço e/ou Data/Horário. Banco e Google Calendar mudam juntos:
 * se o Google recusar a alteração, o banco volta ao estado anterior e a falha é informada.
 */
export async function updateAppointmentEvent(params: {
  agendamentoId: string;
  novoNomeCliente?: string;
  novoTelefone?: string;
  novoServicoNome?: string;
  novaDataHoraInicioIso?: string;
}): Promise<UpdateAppointmentResult> {
  try {
    const supabase = getSupabaseServerClient();

    return await withAgendaLock(supabase, async (): Promise<UpdateAppointmentResult> => {
      const { data: ag, error: fetchErr } = await supabase
        .from('agendamentos')
        .select(
          'id, cliente_id, servico_id, google_event_id, data_hora_inicio, data_hora_fim, status, lembrete_24h_enviado, lembrete_2h_enviado, observacoes, clientes(id, nome, telefone), servicos(id, nome, duracao_minutos)'
        )
        .eq('id', params.agendamentoId)
        .maybeSingle();

      if (fetchErr) throw new Error(`Erro ao buscar agendamento: ${fetchErr.message}`);
      if (!ag) return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Agendamento não encontrado.' };
      if (ag.status === 'cancelado') {
        return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Este agendamento já foi cancelado.' };
      }

      const clienteRel = Array.isArray(ag.clientes) ? ag.clientes[0] : ag.clientes;
      const servicoRel = Array.isArray(ag.servicos) ? ag.servicos[0] : ag.servicos;
      const finalNome = params.novoNomeCliente?.trim() || (clienteRel?.nome as string) || 'Cliente';

      let finalTelefone = (clienteRel?.telefone as string) || '';
      if (params.novoTelefone?.trim()) {
        const variants = getPhoneSearchVariants(params.novoTelefone);
        if (!variants.orFilter) {
          return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Telefone inválido. Informe o número com DDD.' };
        }
        if (!variants.candidates.includes(finalTelefone)) finalTelefone = variants.canonical;
      }

      let finalServicoId = ag.servico_id as string;
      let finalServicoNome = (servicoRel?.nome as string) || 'Procedimento';
      let finalDuracao = Number(servicoRel?.duracao_minutos) || 60;
      if (params.novoServicoNome?.trim()) {
        const match = findCatalogService(await loadServices(supabase), params.novoServicoNome);
        if (!match) {
          return {
            success: false,
            motivo: 'ERRO_VALIDACAO',
            error: `Serviço "${params.novoServicoNome}" não encontrado.`,
          };
        }
        finalServicoId = match.id;
        finalServicoNome = match.nome;
        finalDuracao = match.duracao_minutos;
      }

      const originalStart = new Date(ag.data_hora_inicio as string);
      const start = params.novaDataHoraInicioIso ? new Date(params.novaDataHoraInicioIso) : originalStart;
      if (Number.isNaN(start.getTime())) {
        return { success: false, motivo: 'ERRO_VALIDACAO', error: 'Nova data/horário inválidos.' };
      }
      const startChanged = start.getTime() !== originalStart.getTime();
      const serviceChanged = finalServicoId !== ag.servico_id;
      const slotChanged = startChanged || serviceChanged;
      const end = slotChanged ? addMinutes(start, finalDuracao) : new Date(ag.data_hora_fim as string);

      // Se mudou data/horário ou serviço, revalida disponibilidade real sem conflitar consigo mesmo
      if (slotChanged) {
        const check = await validateSlotBeforeWrite({
          startDateTime: start,
          durationMinutes: finalDuracao,
          excludeAgendamentoId: ag.id as string,
          excludeEventId: ag.google_event_id as string | null,
        });
        if (!check.ok) return { success: false, motivo: check.motivo, error: check.error, sugestoes: check.sugestoes };
      }

      let finalClienteId = ag.cliente_id as string;
      let nomeAnterior = (clienteRel?.nome as string) || '';
      if (finalTelefone !== clienteRel?.telefone) {
        const { existing, canonical } = await findClientByPhone(supabase, finalTelefone);
        finalClienteId = existing?.id ?? (await insertClient(supabase, canonical, finalNome));
        nomeAnterior = existing?.nome ?? finalNome;
      }

      const previous = {
        cliente_id: ag.cliente_id,
        servico_id: ag.servico_id,
        data_hora_inicio: ag.data_hora_inicio,
        data_hora_fim: ag.data_hora_fim,
        lembrete_24h_enviado: ag.lembrete_24h_enviado,
        lembrete_2h_enviado: ag.lembrete_2h_enviado,
      };
      const { error: updErr } = await supabase
        .from('agendamentos')
        .update({
          cliente_id: finalClienteId,
          servico_id: finalServicoId,
          data_hora_inicio: start.toISOString(),
          data_hora_fim: end.toISOString(),
          ...(startChanged ? { lembrete_24h_enviado: false, lembrete_2h_enviado: false } : {}),
        })
        .eq('id', ag.id);
      if (updErr) {
        if (isOverlapError(updErr)) {
          return { success: false, motivo: 'HORARIO_OCUPADO', error: 'Esse horário já está ocupado.' };
        }
        throw new Error(updErr.message);
      }

      try {
        const calendar = getCalendarClient();
        const requestBody = buildEventBody({
          servicoNome: finalServicoNome,
          clienteNome: finalNome,
          clienteTelefone: finalTelefone,
          start,
          end,
          observacoes: ag.observacoes as string | null,
        });
        const target = { calendarId: getCalendarId(), requestBody };
        const options = { timeout: CALENDAR_WRITE_TIMEOUT_MS };
        const eventId = ag.google_event_id as string | null;
        const patched = eventId
          ? await calendar.events.patch({ ...target, eventId }, options).catch((error: unknown) => {
              if (isEventGone(error)) return null;
              throw error;
            })
          : null;
        if (!patched) {
          // O evento foi apagado à mão no Google: cria outro para a agenda continuar completa.
          const created = await calendar.events.insert(target, options);
          await supabase.from('agendamentos').update({ google_event_id: created.data.id }).eq('id', ag.id);
        }
      } catch (calErr) {
        const { error: rollbackErr } = await supabase.from('agendamentos').update(previous).eq('id', ag.id);
        if (rollbackErr) logError('[AGENDA] Falha ao desfazer alteração no banco:', rollbackErr);
        throw new Error(`Google Agenda não aceitou a alteração: ${describeError(calErr)}`);
      }

      if (finalNome !== nomeAnterior && params.novoNomeCliente?.trim()) {
        const { error: nomeErr } = await supabase.from('clientes').update({ nome: finalNome }).eq('id', finalClienteId);
        if (nomeErr) throw new Error(`Erro ao atualizar o nome: ${nomeErr.message}`);
      }

      return {
        success: true,
        clienteNome: finalNome,
        clienteTelefone: finalTelefone,
        servicoNome: finalServicoNome,
        dataHoraInicio: start.toISOString(),
        dataHoraFim: end.toISOString(),
      };
    });
  } catch (error: unknown) {
    logError('[AGENDA] Erro em updateAppointmentEvent:', error);
    return { success: false, motivo: 'ERRO_INTERNO', error: describeError(error) };
  }
}

/**
 * Cancela no banco e remove o evento do Google. Se o Google falhar, o agendamento volta a ficar
 * ativo e a falha é informada, para o horário não ficar preso de um lado só.
 */
export async function cancelAppointmentEvent(params: {
  agendamentoId: string;
  motivo?: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const supabase = getSupabaseServerClient();
    const { data: ag, error: fetchErr } = await supabase
      .from('agendamentos')
      .select('id, status, google_event_id, observacoes')
      .eq('id', params.agendamentoId)
      .maybeSingle();
    if (fetchErr) throw new Error(`Erro ao buscar agendamento: ${fetchErr.message}`);
    if (!ag) return { success: false, error: 'Agendamento não encontrado.' };
    if (ag.status === 'cancelado') return { success: true };

    const nota = params.motivo ? `Cancelado. Motivo: ${params.motivo}` : 'Cancelado pelo cliente/sistema';
    const { error: updErr } = await supabase
      .from('agendamentos')
      .update({ status: 'cancelado', observacoes: [ag.observacoes, nota].filter(Boolean).join(' | ') })
      .eq('id', ag.id);
    if (updErr) throw new Error(updErr.message);

    if (ag.google_event_id) {
      try {
        await getCalendarClient().events.delete(
          { calendarId: getCalendarId(), eventId: ag.google_event_id as string },
          { timeout: CALENDAR_WRITE_TIMEOUT_MS }
        );
      } catch (calErr) {
        if (!isEventGone(calErr)) {
          const { error: rollbackErr } = await supabase
            .from('agendamentos')
            .update({ status: ag.status, observacoes: ag.observacoes })
            .eq('id', ag.id);
          if (rollbackErr) logError('[AGENDA] Falha ao desfazer cancelamento no banco:', rollbackErr);
          throw new Error(`Google Agenda não removeu o evento: ${describeError(calErr)}`);
        }
      }
    }

    return { success: true };
  } catch (error: unknown) {
    logError('[AGENDA] Erro em cancelAppointmentEvent:', error);
    return { success: false, error: describeError(error) };
  }
}
