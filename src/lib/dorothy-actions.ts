import type { SupabaseClient } from '@supabase/supabase-js';
import { fromZonedTime } from 'date-fns-tz';
import { STUDIO_CONFIG } from './constants';
import { getStudioDateParts, type TemporalAnchor } from './date-anchor';
import {
  cancelAppointmentEvent,
  createAppointmentEvent,
  getAvailableSlots,
  rescheduleAppointmentEvent,
  updateAppointmentEvent,
} from './google-calendar';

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
  availabilityText: string;
  activeBookings: ActiveAppointmentSummary[];
  activeBookingsText: string;
}

export interface DorothyActionPayload {
  type: 'CREATE_BOOKING' | 'UPDATE_BOOKING' | 'CANCEL_BOOKING';
  clientName?: string;
  phone?: string;
  service?: string;
  date?: string; // YYYY-MM-DD
  time?: string; // HH:mm
  bookingId?: string;
  reason?: string;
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
 * Busca agendamentos futuros ativos (status !== 'cancelado') pelo telefone e/ou nome da cliente.
 */
export async function searchFutureAppointments(
  supabase: SupabaseClient,
  params: { telefone?: string; nome?: string; fallbackPhone: string }
): Promise<ActiveAppointmentSummary[]> {
  const { data, error } = await supabase
    .from('agendamentos')
    .select('id, data_hora_inicio, status, servicos(nome), clientes!inner(nome, telefone)')
    .neq('status', 'cancelado')
    .gte('data_hora_inicio', new Date().toISOString())
    .order('data_hora_inicio', { ascending: true })
    .limit(50);

  if (error) throw error;

  const targetPhone = params.telefone?.trim() || params.fallbackPhone;
  const targetName = params.nome?.trim() || '';

  const results: ActiveAppointmentSummary[] = [];
  for (const row of data || []) {
    const cliente = unwrapRel(
      row.clientes as { nome?: string; telefone?: string } | Array<{ nome?: string; telefone?: string }>
    );
    const servico = unwrapRel(row.servicos as { nome?: string } | Array<{ nome?: string }>);
    const cNome = (cliente?.nome || '').trim();
    const cTel = (cliente?.telefone || '').trim();

    const phoneOk = targetPhone ? phonesMatch(targetPhone, cTel) : false;
    const nameOk = targetName ? namesMatch(targetName, cNome) : false;

    if (params.telefone && !phoneOk && !(params.nome && nameOk)) continue;
    if (!params.telefone && params.nome && !nameOk) continue;
    if (!params.telefone && !params.nome && !phoneOk) continue;
    if (params.telefone && params.nome && !phoneOk && !nameOk) continue;

    const parts = getStudioDateParts(new Date(row.data_hora_inicio as string), TIMEZONE);
    results.push({
      id: row.id as string,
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
 * Consulta em tempo real os próximos 7 dias (Google Calendar + Supabase + bloqueios do /admin)
 * e os agendamentos ativos do telefone atual para injeção determinística no System Prompt.
 */
export async function loadLiveAgendaSnapshot(
  supabase: SupabaseClient,
  anchor: TemporalAnchor,
  userPhone: string
): Promise<LiveAgendaSnapshot> {
  const next7Days = anchor.days.slice(0, 7);

  const [dayResults, activeBookings] = await Promise.all([
    Promise.all(
      next7Days.map(async (day) => {
        const avail = await getAvailableSlots(day.isoDate, 60);
        if (!avail.success) {
          return `- ${day.label}: falha momentânea na leitura da agenda`;
        }
        if (avail.blockedDay) {
          return `- ${day.label}: FECHADO / BLOQUEADO (${avail.message || 'sem expediente'})`;
        }
        if (avail.slots.length === 0) {
          return `- ${day.label}: LOTADO (nenhum horário livre)`;
        }
        const times = avail.slots.map((s) => s.formattedTime).join(', ');
        return `- ${day.label} [${avail.horarioFuncionamento}]: LIVRE em ${times}`;
      })
    ),
    searchFutureAppointments(supabase, { fallbackPhone: userPhone }).catch((err) => {
      console.error('[DOROTHY] Erro ao carregar agendamentos ativos da cliente:', err);
      return [] as ActiveAppointmentSummary[];
    }),
  ]);

  const activeBookingsText =
    activeBookings.length > 0
      ? activeBookings
          .map(
            (b) =>
              `- bookingId="${b.id}" | ${b.servicoNome} | ${b.diaSemana}, ${b.dataBr} (${b.dataIso}) às ${b.horario} | Titular: ${b.clienteNome} (${b.clienteTelefone})`
          )
          .join('\n')
      : '- Nenhum agendamento futuro ativo para este telefone.';

  return {
    availabilityText: dayResults.join('\n'),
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
 * Intercepta [[ACTION:{...}]] retornado pela IA (ex.: fallback Groq sem tools),
 * remove o bloco antes de enviar ao WhatsApp e executa a operação real no Supabase e Google Calendar.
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

  const clientPhone = (action.phone || params.userPhone).replace(/\D/g, '') || params.userPhone;
  const clientName = (action.clientName || params.knownName || '').trim();
  const firstName = clientName ? clientName.split(' ')[0] : '';

  try {
    if (action.type === 'CREATE_BOOKING') {
      const service = findCatalogService(params.catalog, action.service);
      const dateYmd = action.date ? normalizeDateInput(action.date) : null;
      const timeHm = action.time ? normalizeTimeInput(action.time) : null;

      if (!clientName || clientName.length < 2 || !service || !dateYmd || !timeHm) {
        console.warn('[DOROTHY ACTION] CREATE_BOOKING ignorado por dados incompletos:', action);
        return {
          finalReply:
            cleanReply ||
            'Para concluir seu agendamento, me confirme por favor seu nome completo, o procedimento, a data e o horário desejado.',
          executedAction: null,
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

      if (!res.success) {
        const sug = res.sugestoes;
        const sugestaoTxt =
          sug && sug.horarios.length > 0
            ? ` No dia ${sug.diaSemana}, ${sug.data}, temos horários livres às ${sug.horarios.slice(0, 3).join(', ')}. Qual prefere?`
            : ' Qual outro dia ou horário fica melhor para você?';
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}esse horário acabou de ficar indisponível na agenda.${sugestaoTxt}`,
          executedAction: 'CREATE_BOOKING_CONFLICT',
        };
      }

      const parts = getStudioDateParts(startUtc, TIMEZONE);
      return {
        finalReply:
          cleanReply ||
          `Prontinho${firstName ? `, ${firstName}` : ''}! ✨ Agendamento confirmado:\n${service.nome} — ${parts.weekday}, ${parts.brDate} às ${parts.timeHm}\n📍 ${STUDIO_CONFIG.address}`,
        executedAction: `CREATE_BOOKING:${res.agendamentoId}`,
      };
    }

    if (action.type === 'UPDATE_BOOKING') {
      const items = await searchFutureAppointments(params.supabase, { fallbackPhone: params.userPhone });
      const target = action.bookingId ? items.find((i) => i.id === action.bookingId) : items[0];

      if (!target) {
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não localizei nenhum agendamento futuro ativo no seu telefone para alterar. Quer marcar um novo horário?`,
          executedAction: 'UPDATE_BOOKING_NOT_FOUND',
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

      if (!res.success) {
        if (novaDataHoraInicioIso && !service && !action.clientName && !action.phone) {
          const fallbackRes = await rescheduleAppointmentEvent({
            agendamentoId: target.id,
            novaDataHoraInicioIso,
          });
          if (fallbackRes.success) {
            return { finalReply: cleanReply, executedAction: `UPDATE_BOOKING:${target.id}` };
          }
        }
        const sug = res.sugestoes;
        const sugestaoTxt =
          sug && sug.horarios.length > 0
            ? ` No dia ${sug.diaSemana}, ${sug.data}, temos horários livres às ${sug.horarios.slice(0, 3).join(', ')}.`
            : '';
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não consegui alterar para esse horário porque ele não está livre na agenda.${sugestaoTxt} Qual outro horário você prefere?`,
          executedAction: 'UPDATE_BOOKING_CONFLICT',
        };
      }

      return { finalReply: cleanReply, executedAction: `UPDATE_BOOKING:${target.id}` };
    }

    if (action.type === 'CANCEL_BOOKING') {
      const items = await searchFutureAppointments(params.supabase, { fallbackPhone: params.userPhone });
      const target = action.bookingId ? items.find((i) => i.id === action.bookingId) : items[0];

      if (!target) {
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não encontrei nenhum agendamento futuro ativo no seu telefone para cancelar.`,
          executedAction: 'CANCEL_BOOKING_NOT_FOUND',
        };
      }

      const res = await cancelAppointmentEvent({ agendamentoId: target.id, motivo: action.reason });
      if (!res.success) {
        return {
          finalReply: `${firstName ? `${firstName}, ` : ''}não consegui concluir o cancelamento agora. A Maria Aparecida já vai conferir para você em instantes.`,
          executedAction: 'CANCEL_BOOKING_ERROR',
        };
      }

      return {
        finalReply:
          cleanReply ||
          `Prontinho${firstName ? `, ${firstName}` : ''}. Seu horário de ${target.servicoNome} (${target.dataBr} às ${target.horario}) foi cancelado. Quando quiser remarcar, é só chamar! 🌸`,
        executedAction: `CANCEL_BOOKING:${target.id}`,
      };
    }
  } catch (error) {
    console.error('[DOROTHY ACTION EXECUTOR ERROR]', action, error);
  }

  return { finalReply: cleanReply, executedAction: null };
}
