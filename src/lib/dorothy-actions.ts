import type { SupabaseClient } from '@supabase/supabase-js';
import { addMinutes, isAfter, isBefore } from 'date-fns';
import { fromZonedTime } from 'date-fns-tz';
import { STUDIO_CONFIG } from './constants';
import { describeStudioYmd, getStudioDateParts, type TemporalAnchor } from './date-anchor';
import {
  cancelAppointmentEvent,
  createAppointmentEvent,
  listCalendarBusyIntervals,
  rescheduleAppointmentEvent,
  updateAppointmentEvent,
} from './google-calendar';
import { getStudioScheduleConfig } from './studio-config';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const ACTION_TAG_REGEX = /\[\[ACTION:([\s\S]*?)\]\]/gi;

export interface CatalogServiceItem {
  nome: string;
  slug: string;
  duracaoMinutos: number;
  precoBase: number | null;
  elegivelManutencao: boolean;
}

export interface ActiveAppointmentSummary {
  id: string;
  googleEventId: string | null;
  dataHoraInicio: string;
  dataIso: string;
  dataBr: string;
  diaSemana: string;
  horario: string;
  clienteNome: string;
  clienteTelefone: string;
  servicoNome: string;
}

export interface LiveAgendaSnapshot {
  clienteId: string | null;
  clienteNome: string | null;
  availabilityText: string;
  requestedDateLine: string | null;
  activeBookings: ActiveAppointmentSummary[];
  activeBookingsText: string;
}

export interface DorothyActionPayload {
  type:
    | 'CREATE'
    | 'UPDATE'
    | 'CANCEL'
    | 'CREATE_BOOKING'
    | 'UPDATE_BOOKING'
    | 'CANCEL_BOOKING';
  clientName?: string;
  phone?: string;
  service?: string;
  date?: string; // YYYY-MM-DD
  time?: string; // HH:mm
  bookingId?: string;
  reason?: string;
}

export interface PhoneSearchVariants {
  digits: string;
  last8: string;
  ddd: string;
  phone12: string;
  phone13: string;
  orFilter: string;
}

/**
 * Gera variações de busca de telefone brasileiro (8, 12 e 13 dígitos)
 * para eliminar falhas causadas pela presença ou ausência do 9º dígito no WhatsApp.
 */
export function getPhoneSearchVariants(rawPhone: string): PhoneSearchVariants {
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.length < 8) {
    return {
      digits,
      last8: digits,
      ddd: '55',
      phone12: digits,
      phone13: digits,
      orFilter: '',
    };
  }

  const last8 = digits.slice(-8);
  const withoutCountry = digits.length >= 12 && digits.startsWith('55') ? digits.slice(2) : digits;
  const dddRaw =
    withoutCountry.length >= 11
      ? withoutCountry.slice(0, -9).slice(-2)
      : withoutCountry.length >= 10
        ? withoutCountry.slice(0, -8).slice(-2)
        : '';
  const ddd = dddRaw.length === 2 ? dddRaw : '55';

  const phone12 = `55${ddd}${last8}`;
  const phone13 = `55${ddd}9${last8}`;

  return {
    digits,
    last8,
    ddd,
    phone12,
    phone13,
    orFilter: `telefone.eq.${phone12},telefone.eq.${phone13},telefone.ilike.%${last8}`,
  };
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function phonesMatch(phoneA: string, phoneB: string): boolean {
  const digitsA = phoneA.replace(/\D/g, '');
  const digitsB = phoneB.replace(/\D/g, '');
  if (!digitsA || !digitsB) return false;
  if (digitsA === digitsB) return true;
  const tailA = digitsA.slice(-8);
  const tailB = digitsB.slice(-8);
  return tailA.length >= 8 && tailA === tailB;
}

export function namesMatch(informedName: string, registeredName: string): boolean {
  const tokensA = normalizeText(informedName).split(/\s+/).filter((t) => t.length >= 2);
  const tokensB = normalizeText(registeredName).split(/\s+/).filter((t) => t.length >= 2);
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  return tokensA.some((t) => tokensB.includes(t));
}

function unwrapRel<T>(rel: T | T[] | null | undefined): T | null {
  if (!rel) return null;
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function isWithinDaysAhead(dateYmd: string, todayIso: string, maxDays = 60): boolean {
  const [ty, tm, td] = todayIso.split('-').map(Number);
  const [y, m, d] = dateYmd.split('-').map(Number);
  if (!isValidCalendarYmd(ty, tm, td) || !isValidCalendarYmd(y, m, d)) return false;
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const targetUtc = Date.UTC(y, m - 1, d);
  const diffDays = Math.round((targetUtc - todayUtc) / (24 * 60 * 60 * 1000));
  return diffDays >= 0 && diffDays <= maxDays;
}

export function normalizeDateInput(input: string): string | null {
  const value = input.trim();
  const iso = value.match(/(?:^|\b)(\d{4})-(\d{1,2})-(\d{1,2})(?:\b|$)/);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (!isValidCalendarYmd(year, month, day)) return null;
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const br = value.match(/(?:^|\b)(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?:\b|$)/);
  if (br) {
    const nowParts = getStudioDateParts(new Date(), TIMEZONE);
    const currentYear = Number(nowParts.isoDate.slice(0, 4));
    const day = Number(br[1]);
    const month = Number(br[2]);
    let year = br[3] ? Number(br[3]) : currentYear;
    if (br[3] && year < 100) year += 2000;
    if (!isValidCalendarYmd(year, month, day)) return null;
    let ymd = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!br[3] && ymd < nowParts.isoDate) {
      year += 1;
      if (!isValidCalendarYmd(year, month, day)) return null;
      ymd = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return ymd;
  }
  return null;
}

/**
 * Extrai a primeira data explícita mencionada pela cliente (ex.: "30/12", "30/12/26", "2026-12-30")
 * dentro da janela de hoje até +60 dias.
 */
export function extractRequestedDateYmd(message: string, anchor: TemporalAnchor): string | null {
  const matches = message.match(/\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\b/g);
  if (!matches) return null;
  for (const token of matches) {
    const ymd = normalizeDateInput(token);
    if (ymd && isWithinDaysAhead(ymd, anchor.todayIso, 60)) {
      return ymd;
    }
  }
  return null;
}

export function normalizeTimeInput(input: string): string | null {
  const match = input.trim().match(/(\d{1,2})\s*(?::|h)?\s*(\d{2})?/i);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function findCatalogService(catalog: CatalogServiceItem[], requested?: string): CatalogServiceItem | null {
  if (!requested) return null;
  const wanted = normalizeText(requested);
  const exact = catalog.find((s) => normalizeText(s.nome) === wanted || s.slug === wanted);
  if (exact) return exact;
  const partial = catalog.filter(
    (s) => normalizeText(s.nome).includes(wanted) || wanted.includes(normalizeText(s.nome))
  );
  if (partial.length === 1) return partial[0];
  const tokens = wanted.split(/\s+/).filter((t) => t.length >= 4);
  const byToken = catalog.filter((s) => tokens.some((t) => normalizeText(s.nome).includes(t)));
  return byToken.length === 1 ? byToken[0] : null;
}

/**
 * Localiza cliente pelas variações de 8, 12 e 13 dígitos (.or)
 * e busca todos os agendamentos futuros com status = 'confirmado' em todos os cliente_id encontrados.
 */
export async function searchFutureAppointments(
  supabase: SupabaseClient,
  params: { telefone?: string; nome?: string; fallbackPhone: string }
): Promise<ActiveAppointmentSummary[]> {
  const variants = getPhoneSearchVariants(params.telefone?.trim() || params.fallbackPhone || '');

  if (variants.last8.length >= 8 && !params.nome?.trim()) {
    const { data: clientesMatch, error: cliErr } = await supabase
      .from('clientes')
      .select('id, nome, telefone')
      .or(variants.orFilter)
      .order('created_at', { ascending: true });

    if (cliErr) throw cliErr;
    const clienteIds = (clientesMatch || []).map((c) => c.id as string);
    if (clienteIds.length === 0) return [];

    const clienteMap = new Map(
      (clientesMatch || []).map((c) => [
        c.id as string,
        { nome: ((c.nome as string) || '').trim(), telefone: ((c.telefone as string) || '').trim() },
      ])
    );

    const { data: rows, error: agErr } = await supabase
      .from('agendamentos')
      .select('id, cliente_id, google_event_id, data_hora_inicio, status, servicos(nome)')
      .in('cliente_id', clienteIds)
      .eq('status', 'confirmado')
      .gte('data_hora_inicio', new Date().toISOString())
      .order('data_hora_inicio', { ascending: true });

    if (agErr) throw agErr;

    return (rows || []).map((row) => {
      const cli = clienteMap.get(row.cliente_id as string);
      const servico = unwrapRel(row.servicos as { nome?: string } | Array<{ nome?: string }>);
      const parts = getStudioDateParts(new Date(row.data_hora_inicio as string), TIMEZONE);
      return {
        id: row.id as string,
        googleEventId: (row.google_event_id as string | null) ?? null,
        dataHoraInicio: row.data_hora_inicio as string,
        dataIso: parts.isoDate,
        dataBr: parts.brDate,
        diaSemana: parts.weekday,
        horario: parts.timeHm,
        clienteNome: cli?.nome || '',
        clienteTelefone: cli?.telefone || '',
        servicoNome: servico?.nome || 'Procedimento',
      };
    });
  }

  // Busca ampla quando um nome foi explicitamente informado
  const { data, error } = await supabase
    .from('agendamentos')
    .select('id, google_event_id, data_hora_inicio, status, servicos(nome), clientes!inner(nome, telefone)')
    .eq('status', 'confirmado')
    .gte('data_hora_inicio', new Date().toISOString())
    .order('data_hora_inicio', { ascending: true })
    .limit(50);

  if (error) throw error;

  const targetName = params.nome?.trim() || '';
  const results: ActiveAppointmentSummary[] = [];
  for (const row of data || []) {
    const cliente = unwrapRel(
      row.clientes as { nome?: string; telefone?: string } | Array<{ nome?: string; telefone?: string }>
    );
    const servico = unwrapRel(row.servicos as { nome?: string } | Array<{ nome?: string }>);
    const cNome = (cliente?.nome || '').trim();
    const cTel = (cliente?.telefone || '').trim();

    const phoneOk = variants.digits ? phonesMatch(variants.digits, cTel) : false;
    const nameOk = targetName ? namesMatch(targetName, cNome) : false;

    if (params.telefone && !phoneOk && !(targetName && nameOk)) continue;
    if (!params.telefone && targetName && !nameOk) continue;
    if (!params.telefone && !targetName && !phoneOk) continue;
    if (params.telefone && targetName && !phoneOk && !nameOk) continue;

    const parts = getStudioDateParts(new Date(row.data_hora_inicio as string), TIMEZONE);
    results.push({
      id: row.id as string,
      googleEventId: (row.google_event_id as string | null) ?? null,
      dataHoraInicio: row.data_hora_inicio as string,
      dataIso: parts.isoDate,
      dataBr: parts.brDate,
      diaSemana: parts.weekday,
      horario: parts.timeHm,
      clienteNome: cNome,
      clienteTelefone: cTel,
      servicoNome: servico?.nome || 'Procedimento',
    });
  }

  return results;
}

function computeDayFreeTimes(params: {
  isoDate: string;
  nowDate: Date;
  startH: number;
  startM: number;
  endH: number;
  endM: number;
  stepMinutes: number;
  busyIntervals: Array<{ start: Date; end: Date }>;
}): string[] {
  const workStartUtc = fromZonedTime(
    `${params.isoDate}T${String(params.startH).padStart(2, '0')}:${String(params.startM).padStart(2, '0')}:00`,
    TIMEZONE
  );
  const workEndUtc = fromZonedTime(
    `${params.isoDate}T${String(params.endH).padStart(2, '0')}:${String(params.endM).padStart(2, '0')}:00`,
    TIMEZONE
  );

  const freeTimes: string[] = [];
  let cursorUtc = new Date(workStartUtc);
  while (true) {
    const candidateEndUtc = addMinutes(cursorUtc, 60);
    if (isAfter(candidateEndUtc, workEndUtc)) break;
    if (!isBefore(cursorUtc, params.nowDate)) {
      const hasConflict = params.busyIntervals.some(
        (busy) => isBefore(cursorUtc, busy.end) && isAfter(candidateEndUtc, busy.start)
      );
      if (!hasConflict) {
        freeTimes.push(getStudioDateParts(cursorUtc, TIMEZONE).timeHm);
      }
    }
    cursorUtc = addMinutes(cursorUtc, params.stepMinutes);
  }
  return freeTimes;
}

/**
 * Consulta em tempo real com máxima velocidade (chamadas em paralelo + cálculo em memória):
 * 1) Cliente + agendamentos confirmados pelos últimos 8 dígitos (logando [DOROTHY DB CHECK])
 * 2) Horários livres nos próximos 7 dias (compacto) + data específica mencionada pela cliente (até +60 dias)
 */
export async function loadLiveAgendaSnapshot(
  supabase: SupabaseClient,
  anchor: TemporalAnchor,
  userPhone: string,
  userMessage?: string
): Promise<LiveAgendaSnapshot> {
  const variants = getPhoneSearchVariants(userPhone);
  const next7Days = anchor.days.slice(0, 7);
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const rangeStartIso = fromZonedTime(`${next7Days[0].isoDate}T00:00:00`, TIMEZONE).toISOString();
  const rangeEndIso = fromZonedTime(`${next7Days[next7Days.length - 1].isoDate}T23:59:59.999`, TIMEZONE).toISOString();

  const requestedYmd = userMessage ? extractRequestedDateYmd(userMessage, anchor) : null;
  const needsExtraDateQuery = Boolean(requestedYmd && !next7Days.some((d) => d.isoDate === requestedYmd));
  const reqStartIso = requestedYmd ? fromZonedTime(`${requestedYmd}T00:00:00`, TIMEZONE).toISOString() : '';
  const reqEndIso = requestedYmd ? fromZonedTime(`${requestedYmd}T23:59:59.999`, TIMEZONE).toISOString() : '';

  const [clientesRes, busyRowsRes, studioConfig, calendarBusyIntervals, reqBusyRowsRes, reqCalendarBusy] =
    await Promise.all([
      variants.last8.length >= 8
        ? supabase
            .from('clientes')
            .select('id, nome, telefone')
            .or(variants.orFilter)
            .order('created_at', { ascending: true })
        : Promise.resolve({ data: null, error: null }),
      supabase
        .from('agendamentos')
        .select('data_hora_inicio, data_hora_fim')
        .eq('status', 'confirmado')
        .lt('data_hora_inicio', rangeEndIso)
        .gt('data_hora_fim', rangeStartIso)
        .order('data_hora_inicio', { ascending: true }),
      getStudioScheduleConfig(supabase),
      listCalendarBusyIntervals(rangeStartIso, rangeEndIso, 3000),
      needsExtraDateQuery
        ? supabase
            .from('agendamentos')
            .select('data_hora_inicio, data_hora_fim')
            .eq('status', 'confirmado')
            .lt('data_hora_inicio', reqEndIso)
            .gt('data_hora_fim', reqStartIso)
            .order('data_hora_inicio', { ascending: true })
        : Promise.resolve({ data: null, error: null }),
      needsExtraDateQuery ? listCalendarBusyIntervals(reqStartIso, reqEndIso, 3000) : Promise.resolve([]),
    ]);

  const clientesMatch = (clientesRes.data || []) as Array<{ id: string; nome: string | null; telefone: string }>;
  const clienteIds = clientesMatch.map((c) => c.id);
  const primaryCliente = clientesMatch[0] ?? null;

  let activeBookings: ActiveAppointmentSummary[] = [];
  if (clienteIds.length > 0) {
    const { data: bookingsData, error: bookingsErr } = await supabase
      .from('agendamentos')
      .select('id, cliente_id, google_event_id, data_hora_inicio, status, servicos(nome)')
      .in('cliente_id', clienteIds)
      .eq('status', 'confirmado')
      .gte('data_hora_inicio', nowIso)
      .order('data_hora_inicio', { ascending: true });

    if (bookingsErr) {
      console.error('[DOROTHY DB CHECK ERROR]', bookingsErr);
    } else {
      const clienteMap = new Map(
        clientesMatch.map((c) => [c.id, { nome: (c.nome || '').trim(), telefone: (c.telefone || '').trim() }])
      );
      activeBookings = (bookingsData || []).map((row) => {
        const cli = clienteMap.get(row.cliente_id as string);
        const servico = unwrapRel(row.servicos as { nome?: string } | Array<{ nome?: string }>);
        const parts = getStudioDateParts(new Date(row.data_hora_inicio as string), TIMEZONE);
        return {
          id: row.id as string,
          googleEventId: (row.google_event_id as string | null) ?? null,
          dataHoraInicio: row.data_hora_inicio as string,
          dataIso: parts.isoDate,
          dataBr: parts.brDate,
          diaSemana: parts.weekday,
          horario: parts.timeHm,
          clienteNome: cli?.nome || '',
          clienteTelefone: cli?.telefone || '',
          servicoNome: servico?.nome || 'Procedimento',
        };
      });
    }
  }

  console.log('[DOROTHY DB CHECK]', {
    phoneDigits: variants.digits,
    last8: variants.last8,
    phone12: variants.phone12,
    phone13: variants.phone13,
    clienteIds,
    agendamentosEncontrados: activeBookings.length,
    requestedYmd,
  });

  const allBusyIntervals: Array<{ start: Date; end: Date }> = [...calendarBusyIntervals];
  for (const row of busyRowsRes.data || []) {
    allBusyIntervals.push({
      start: new Date(row.data_hora_inicio as string),
      end: new Date(row.data_hora_fim as string),
    });
  }

  const [startH = 8, startM = 30] = studioConfig.horarioInicio.split(':').map(Number);
  const [endH = 19, endM = 0] = studioConfig.horarioFim.split(':').map(Number);
  const stepMinutes = studioConfig.intervaloMinutos || 30;

  const availabilityLines = next7Days.map((day) => {
    if (day.dayOfWeek === 6 && !studioConfig.liberarSabado) return `${day.compactLabel}: FECHADO`;
    if (day.dayOfWeek === 0 && !studioConfig.liberarDomingo) return `${day.compactLabel}: FECHADO`;

    const freeTimes = computeDayFreeTimes({
      isoDate: day.isoDate,
      nowDate,
      startH,
      startM,
      endH,
      endM,
      stepMinutes,
      busyIntervals: allBusyIntervals,
    });

    return freeTimes.length === 0
      ? `${day.compactLabel}: LOTADO`
      : `${day.compactLabel}: ${freeTimes.join(', ')}`;
  });

  let requestedDateLine: string | null = null;
  if (requestedYmd) {
    const desc = describeStudioYmd(requestedYmd, TIMEZONE);
    if (desc.dayOfWeek === 6 && !studioConfig.liberarSabado) {
      requestedDateLine = `DATA SOLICITADA: ${desc.diaSemana}, ${desc.brDate} | FECHADO (Sábado fechado)`;
    } else if (desc.dayOfWeek === 0 && !studioConfig.liberarDomingo) {
      requestedDateLine = `DATA SOLICITADA: ${desc.diaSemana}, ${desc.brDate} | FECHADO (Domingo fechado)`;
    } else {
      const targetBusyIntervals: Array<{ start: Date; end: Date }> = needsExtraDateQuery
        ? [
            ...reqCalendarBusy,
            ...(reqBusyRowsRes.data || []).map((row) => ({
              start: new Date(row.data_hora_inicio as string),
              end: new Date(row.data_hora_fim as string),
            })),
          ]
        : allBusyIntervals;

      const reqFreeTimes = computeDayFreeTimes({
        isoDate: requestedYmd,
        nowDate,
        startH,
        startM,
        endH,
        endM,
        stepMinutes,
        busyIntervals: targetBusyIntervals,
      });

      requestedDateLine =
        reqFreeTimes.length === 0
          ? `DATA SOLICITADA: ${desc.diaSemana}, ${desc.brDate} | LOTADO (sem horários livres)`
          : `DATA SOLICITADA: ${desc.diaSemana}, ${desc.brDate} | Livres: ${reqFreeTimes.join(', ')}`;
    }
  }

  const activeBookingsText =
    activeBookings.length > 0
      ? activeBookings
          .map(
            (b) =>
              `- id:${b.id} | ${b.servicoNome} | ${b.diaSemana} ${b.dataBr} ${b.horario}`
          )
          .join('\n')
      : '- Nenhum';

  return {
    clienteId: primaryCliente?.id || null,
    clienteNome: primaryCliente?.nome?.trim() || null,
    availabilityText: availabilityLines.join('\n'),
    requestedDateLine,
    activeBookings,
    activeBookingsText,
  };
}

export function stripDorothyActionTags(text: string): string {
  return text.replace(ACTION_TAG_REGEX, '').trim();
}

function extractLastActionPayload(text: string): DorothyActionPayload | null {
  const matches = Array.from(text.matchAll(ACTION_TAG_REGEX));
  if (matches.length === 0) return null;

  for (let i = matches.length - 1; i >= 0; i--) {
    const rawJson = (matches[i][1] || '').trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as DorothyActionPayload;
      if (parsed && typeof parsed.type === 'string') {
        return parsed;
      }
    } catch (err) {
      console.error('[DOROTHY ACTION PARSE ERROR]', rawJson, err);
    }
  }
  return null;
}

/**
 * Intercepta [[ACTION:{...}]] retornado pela IA (Gemini ou Groq),
 * remove o bloco antes de enviar ao WhatsApp e executa a operação real no Supabase + Google Calendar.
 * Regra de segurança: se a operação falhar por qualquer motivo, nunca envia falsa confirmação.
 */
export async function executeDorothyActionIfPresent(params: {
  rawReply: string;
  userPhone: string;
  knownName: string;
  catalog: CatalogServiceItem[];
  supabase: SupabaseClient;
  alreadyExecutedByNativeTool: boolean;
}): Promise<{ finalReply: string; executedAction: string | null }> {
  const cleanReply = stripDorothyActionTags(params.rawReply);
  const action = extractLastActionPayload(params.rawReply);

  if (!action || params.alreadyExecutedByNativeTool) {
    return { finalReply: cleanReply, executedAction: null };
  }

  const normalizedType = action.type.toUpperCase();
  const isCreate = normalizedType === 'CREATE' || normalizedType === 'CREATE_BOOKING';
  const isUpdate = normalizedType === 'UPDATE' || normalizedType === 'UPDATE_BOOKING';
  const isCancel = normalizedType === 'CANCEL' || normalizedType === 'CANCEL_BOOKING';

  const clientPhone = (action.phone || params.userPhone).replace(/\D/g, '') || params.userPhone;
  const clientName = (action.clientName || params.knownName || '').trim();
  const firstName = clientName ? clientName.split(' ')[0] : '';
  const honestFailureReply = `${firstName ? `${firstName}, ` : ''}não foi possível concluir essa alteração na agenda agora. Por favor, aguarde um instante que a Maria Aparecida já vai verificar para você.`;

  try {
    if (isCreate) {
      const service = findCatalogService(params.catalog, action.service);
      const dateYmd = action.date ? normalizeDateInput(action.date) : null;
      const timeHm = action.time ? normalizeTimeInput(action.time) : null;

      if (!clientName || clientName.length < 2 || !service || !dateYmd || !timeHm) {
        console.log('[DOROTHY ACTION EXEC]', { type: 'CREATE', success: false, reason: 'INVALID_DATA', action });
        return {
          finalReply:
            'Não foi possível concluir o registro na agenda porque faltou confirmar algum dado (nome completo, procedimento, data ou horário). Pode me confirmar esses dados para eu registrar certinho?',
          executedAction: 'CREATE_INVALID_DATA',
        };
      }

      const startUtc = fromZonedTime(`${dateYmd}T${timeHm}:00`, TIMEZONE);
      const res = await createAppointmentEvent({
        clienteNome: clientName,
        clienteTelefone: params.userPhone,
        servicoNome: service.nome,
        dataHoraInicioIso: startUtc.toISOString(),
        duracaoMinutos: service.duracaoMinutos,
        observacoes: phonesMatch(clientPhone, params.userPhone)
          ? undefined
          : `Telefone informado: ${clientPhone}`,
      });

      console.log('[DOROTHY ACTION EXEC]', {
        type: 'CREATE',
        success: res.success,
        agendamentoId: res.agendamentoId || null,
        googleEventId: res.eventId || null,
        error: res.error || null,
      });

      if (!res.success) {
        const sug = res.sugestoes;
        const sugestaoTxt =
          sug && sug.horarios.length > 0
            ? ` No dia ${sug.diaSemana}, ${sug.data}, temos horários livres às ${sug.horarios.slice(0, 3).join(', ')}. Qual prefere?`
            : ' Qual outro dia ou horário fica melhor para você?';
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não foi possível concluir o agendamento porque esse horário está indisponível na agenda.${sugestaoTxt}`,
          executedAction: 'CREATE_CONFLICT_OR_ERROR',
        };
      }

      const parts = getStudioDateParts(startUtc, TIMEZONE);
      return {
        finalReply:
          cleanReply ||
          `Prontinho${firstName ? `, ${firstName}` : ''}! ✨ Agendamento confirmado:\n${service.nome} — ${parts.weekday}, ${parts.brDate} às ${parts.timeHm}\n📍 ${STUDIO_CONFIG.address}`,
        executedAction: `CREATE:${res.agendamentoId}`,
      };
    }

    if (isUpdate) {
      const items = await searchFutureAppointments(params.supabase, { fallbackPhone: params.userPhone });
      const target = action.bookingId ? (items.find((i) => i.id === action.bookingId) ?? items[0]) : items[0];

      if (!target) {
        console.log('[DOROTHY ACTION EXEC]', { type: 'UPDATE', success: false, reason: 'NOT_FOUND', action });
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não localizei nenhum agendamento futuro confirmado no seu telefone para alterar. Se desejar, podemos marcar um novo horário.`,
          executedAction: 'UPDATE_NOT_FOUND',
        };
      }

      const dateYmd = action.date ? normalizeDateInput(action.date) : null;
      const timeHm = action.time ? normalizeTimeInput(action.time) : null;
      const novaDataHoraInicioIso =
        dateYmd && timeHm ? fromZonedTime(`${dateYmd}T${timeHm}:00`, TIMEZONE).toISOString() : undefined;

      const service = action.service ? findCatalogService(params.catalog, action.service) : null;
      const res = await updateAppointmentEvent({
        agendamentoId: target.id,
        novoNomeCliente: action.clientName?.trim() || undefined,
        novoTelefone: action.phone?.replace(/\D/g, '') || undefined,
        novoServicoNome: service?.nome,
        novaDataHoraInicioIso,
      });

      console.log('[DOROTHY ACTION EXEC]', {
        type: 'UPDATE',
        bookingId: target.id,
        success: res.success,
        error: res.error || null,
      });

      if (!res.success) {
        if (novaDataHoraInicioIso && !service && !action.clientName && !action.phone) {
          const fallbackRes = await rescheduleAppointmentEvent({
            agendamentoId: target.id,
            novaDataHoraInicioIso,
          });
          console.log('[DOROTHY ACTION EXEC]', {
            type: 'UPDATE_RESCHEDULE_FALLBACK',
            bookingId: target.id,
            success: fallbackRes.success,
            error: fallbackRes.error || null,
          });
          if (fallbackRes.success) {
            return { finalReply: cleanReply, executedAction: `UPDATE:${target.id}` };
          }
        }
        const sug = res.sugestoes;
        const sugestaoTxt =
          sug && sug.horarios.length > 0
            ? ` No dia ${sug.diaSemana}, ${sug.data}, temos horários livres às ${sug.horarios.slice(0, 3).join(', ')}.`
            : '';
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não foi possível concluir a alteração na agenda porque esse horário não está disponível.${sugestaoTxt} Qual outro horário você prefere?`,
          executedAction: 'UPDATE_FAILED',
        };
      }

      return { finalReply: cleanReply, executedAction: `UPDATE:${target.id}` };
    }

    if (isCancel) {
      const items = await searchFutureAppointments(params.supabase, { fallbackPhone: params.userPhone });
      const target = action.bookingId ? (items.find((i) => i.id === action.bookingId) ?? items[0]) : items[0];

      if (!target) {
        console.log('[DOROTHY ACTION EXEC]', { type: 'CANCEL', success: false, reason: 'NOT_FOUND', action });
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não encontrei nenhum agendamento futuro confirmado no seu telefone para cancelar.`,
          executedAction: 'CANCEL_NOT_FOUND',
        };
      }

      const res = await cancelAppointmentEvent({ agendamentoId: target.id, motivo: action.reason });
      console.log('[DOROTHY ACTION EXEC]', {
        type: 'CANCEL',
        bookingId: target.id,
        googleEventId: target.googleEventId,
        success: res.success,
        error: res.error || null,
      });

      if (!res.success) {
        return {
          finalReply: honestFailureReply,
          executedAction: 'CANCEL_ERROR',
        };
      }

      return {
        finalReply:
          cleanReply ||
          `Prontinho${firstName ? `, ${firstName}` : ''}. Seu horário de ${target.servicoNome} (${target.dataBr} às ${target.horario}) foi cancelado. Quando quiser remarcar, é só chamar! 🌸`,
        executedAction: `CANCEL:${target.id}`,
      };
    }
  } catch (error) {
    console.error('[DOROTHY ACTION EXEC]', { type: action.type, success: false, error });
    return { finalReply: honestFailureReply, executedAction: 'ACTION_EXCEPTION' };
  }

  return { finalReply: cleanReply, executedAction: null };
}
