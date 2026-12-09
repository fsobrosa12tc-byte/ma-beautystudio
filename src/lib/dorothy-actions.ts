import type { SupabaseClient } from '@supabase/supabase-js';
import { addMinutes, isAfter, isBefore } from 'date-fns';
import { fromZonedTime } from 'date-fns-tz';
import { STUDIO_CONFIG } from './constants';
import { getStudioDateParts, type TemporalAnchor } from './date-anchor';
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

export function normalizeDateInput(input: string): string | null {
  const value = input.trim();
  const iso = value.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const br = value.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (br) {
    const nowParts = getStudioDateParts(new Date(), TIMEZONE);
    const currentYear = Number(nowParts.isoDate.slice(0, 4));
    let year = br[3] ? Number(br[3]) : currentYear;
    if (year < 100) year += 2000;
    return `${year}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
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

/**
 * Consulta em tempo real com máxima velocidade (4 chamadas em paralelo + cálculo em memória):
 * 1) Cliente + agendamentos confirmados pelos últimos 8 dígitos (logando [DOROTHY DB CHECK])
 * 2) Horários ocupados + livres nos próximos 14 dias (Supabase + Google Calendar com timeout 3000ms + bloqueios /admin)
 */
export async function loadLiveAgendaSnapshot(
  supabase: SupabaseClient,
  anchor: TemporalAnchor,
  userPhone: string
): Promise<LiveAgendaSnapshot> {
  const variants = getPhoneSearchVariants(userPhone);
  const next14Days = anchor.days.slice(0, 14);
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const rangeStartIso = fromZonedTime(`${next14Days[0].isoDate}T00:00:00`, TIMEZONE).toISOString();
  const rangeEndIso = fromZonedTime(`${next14Days[next14Days.length - 1].isoDate}T23:59:59.999`, TIMEZONE).toISOString();

  const [clientesRes, busyRowsRes, studioConfig, calendarBusyIntervals] = await Promise.all([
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
  });

  // Unifica intervalos ocupados do Supabase + Google Calendar e agrupa por dia em memória
  const allBusyIntervals: Array<{ start: Date; end: Date }> = [...calendarBusyIntervals];
  const occupiedByDay = new Map<string, string[]>();

  for (const row of busyRowsRes.data || []) {
    const start = new Date(row.data_hora_inicio as string);
    const end = new Date(row.data_hora_fim as string);
    allBusyIntervals.push({ start, end });

    const startParts = getStudioDateParts(start, TIMEZONE);
    const endParts = getStudioDateParts(end, TIMEZONE);
    const list = occupiedByDay.get(startParts.isoDate) ?? [];
    list.push(`${startParts.timeHm}-${endParts.timeHm}`);
    occupiedByDay.set(startParts.isoDate, list);
  }

  const [startH = 8, startM = 30] = studioConfig.horarioInicio.split(':').map(Number);
  const [endH = 19, endM = 0] = studioConfig.horarioFim.split(':').map(Number);
  const stepMinutes = studioConfig.intervaloMinutos || 30;
  const horarioFuncionamento = `${studioConfig.horarioInicio} às ${studioConfig.horarioFim}`;

  const availabilityLines = next14Days.map((day) => {
    if (day.dayOfWeek === 6 && !studioConfig.liberarSabado) {
      return `- ${day.label}: FECHADO / BLOQUEADO (Sábado fechado)`;
    }
    if (day.dayOfWeek === 0 && !studioConfig.liberarDomingo) {
      return `- ${day.label}: FECHADO / BLOQUEADO (Domingo fechado)`;
    }

    const workStartUtc = fromZonedTime(
      `${day.isoDate}T${String(startH).padStart(2, '0')}:${String(startM).padStart(2, '0')}:00`,
      TIMEZONE
    );
    const workEndUtc = fromZonedTime(
      `${day.isoDate}T${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}:00`,
      TIMEZONE
    );

    const freeTimes: string[] = [];
    let cursorUtc = new Date(workStartUtc);
    while (true) {
      const candidateEndUtc = addMinutes(cursorUtc, 60);
      if (isAfter(candidateEndUtc, workEndUtc)) break;
      if (!isBefore(cursorUtc, nowDate)) {
        const hasConflict = allBusyIntervals.some(
          (busy) => isBefore(cursorUtc, busy.end) && isAfter(candidateEndUtc, busy.start)
        );
        if (!hasConflict) {
          freeTimes.push(getStudioDateParts(cursorUtc, TIMEZONE).timeHm);
        }
      }
      cursorUtc = addMinutes(cursorUtc, stepMinutes);
    }

    const occupied = occupiedByDay.get(day.isoDate) || [];
    const occupiedNote = occupied.length > 0 ? ` | OCUPADO: ${occupied.join(', ')}` : '';
    if (freeTimes.length === 0) {
      return `- ${day.label}: LOTADO (nenhum horário livre)${occupiedNote}`;
    }
    return `- ${day.label} [${horarioFuncionamento}]: LIVRE em ${freeTimes.join(', ')}${occupiedNote}`;
  });

  const activeBookingsText =
    activeBookings.length > 0
      ? activeBookings
          .map(
            (b) =>
              `- bookingId: "${b.id}" | servico: "${b.servicoNome}" | data: "${b.dataBr}" (${b.dataIso}, ${b.diaSemana}) | hora: "${b.horario}" | google_event_id: "${b.googleEventId || 'null'}" | cliente: "${b.clienteNome}" (${b.clienteTelefone})`
          )
          .join('\n')
      : '- Nenhum agendamento futuro confirmado para este telefone.';

  return {
    clienteId: primaryCliente?.id || null,
    clienteNome: primaryCliente?.nome?.trim() || null,
    availabilityText: availabilityLines.join('\n'),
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
