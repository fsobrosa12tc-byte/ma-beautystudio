import type { SupabaseClient } from '@supabase/supabase-js';
import { fromZonedTime } from 'date-fns-tz';
import { STUDIO_CONFIG } from './constants';
import { describeStudioYmd, getStudioDateParts, type TemporalAnchor } from './date-anchor';
import {
  cancelAppointmentEvent,
  computeFreeSlots,
  createAppointmentEvent,
  getOccupiedIntervals,
  updateAppointmentEvent,
  type OccupiedInterval,
  type SuggestedDaySlots,
} from './google-calendar';
import { logError } from './log-safe';
import { findCatalogService, normalizeText, type CatalogServiceItem } from './services-catalog';
import { getStudioScheduleConfig } from './studio-config';
import { getPhoneSearchVariants, phonesMatch } from './whatsapp-phone';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const ACTION_TAG_REGEX = /\[\[ACTION:([\s\S]*?)\]\]/gi;
export const MAX_DAYS_AHEAD = 60;
/** Reservas futuras que um telefone não comprovado (site) pode acumular. */
const MAX_WEB_BOOKINGS_PER_PHONE = 2;

/**
 * Quem está conversando. `verified` só é true no WhatsApp, onde o número vem do próprio aplicativo.
 * No site o telefone é digitado e pode ser de outra pessoa: nada do cadastro pode ser lido ou alterado.
 */
export interface ClientIdentity {
  phone: string;
  verified: boolean;
}

export const WEB_MANAGE_REPLY = `Para proteger os dados das clientes, consultar, remarcar ou cancelar horários é só pelo WhatsApp, onde reconheço o seu número. É rapidinho: https://wa.me/${STUDIO_CONFIG.whatsappNumber} 💕`;

export interface ActiveAppointmentSummary {
  id: string;
  dataHoraInicio: string;
  dataIso: string;
  dataBr: string;
  diaSemana: string;
  horario: string;
  clienteNome: string;
  servicoNome: string;
}

export interface LiveAgendaSnapshot {
  clienteNome: string | null;
  availabilityText: string;
  requestedDateLine: string | null;
  activeBookings: ActiveAppointmentSummary[];
  activeBookingsText: string;
  /** false quando o Google Agenda não respondeu: nenhum horário pode ser oferecido. */
  agendaDisponivel: boolean;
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

export function isWithinDaysAhead(dateYmd: string, todayIso: string, maxDays = MAX_DAYS_AHEAD): boolean {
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
    if (ymd && isWithinDaysAhead(ymd, anchor.todayIso, MAX_DAYS_AHEAD)) {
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

interface ClientBookings {
  clienteNome: string | null;
  bookings: ActiveAppointmentSummary[];
}

/** Agendamentos futuros confirmados do número comprovado. Nunca busca por nome. */
export async function loadClientBookings(supabase: SupabaseClient, phone: string): Promise<ClientBookings> {
  const { orFilter } = getPhoneSearchVariants(phone);
  if (!orFilter) return { clienteNome: null, bookings: [] };

  const { data: clientes, error: cliErr } = await supabase
    .from('clientes')
    .select('id, nome')
    .or(orFilter)
    .order('created_at', { ascending: true });
  if (cliErr) throw new Error(`Erro ao buscar cliente: ${cliErr.message}`);
  if (!clientes?.length) return { clienteNome: null, bookings: [] };

  const nomes = new Map(clientes.map((c) => [c.id as string, ((c.nome as string) || '').trim()]));
  const { data: rows, error: agErr } = await supabase
    .from('agendamentos')
    .select('id, cliente_id, data_hora_inicio, servicos(nome)')
    .in('cliente_id', [...nomes.keys()])
    .eq('status', 'confirmado')
    .gte('data_hora_inicio', new Date().toISOString())
    .order('data_hora_inicio', { ascending: true });
  if (agErr) throw new Error(`Erro ao buscar agendamentos: ${agErr.message}`);

  return {
    clienteNome: nomes.get(clientes[0].id as string) || null,
    bookings: (rows || []).map((row) => {
      const servico = unwrapRel(row.servicos as { nome?: string } | Array<{ nome?: string }>);
      const parts = getStudioDateParts(new Date(row.data_hora_inicio as string), TIMEZONE);
      return {
        id: row.id as string,
        dataHoraInicio: row.data_hora_inicio as string,
        dataIso: parts.isoDate,
        dataBr: parts.brDate,
        diaSemana: parts.weekday,
        horario: parts.timeHm,
        clienteNome: nomes.get(row.cliente_id as string) || '',
        servicoNome: servico?.nome || 'Procedimento',
      };
    }),
  };
}

/**
 * Fotografia da agenda usada no prompt: horários livres dos próximos 7 dias (e da data pedida) e,
 * apenas para número comprovado, os agendamentos da própria cliente.
 * Se o Google Agenda falhar, a conversa continua sem oferecer horários (agendaDisponivel: false).
 */
export async function loadLiveAgendaSnapshot(
  supabase: SupabaseClient,
  anchor: TemporalAnchor,
  identity: ClientIdentity,
  userMessage?: string,
  serviceDurationMinutes: number = 60
): Promise<LiveAgendaSnapshot> {
  const next7Days = anchor.days.slice(0, 7);
  const now = new Date();
  const durationMinutes = Math.max(30, serviceDurationMinutes || 60);
  const requestedYmd = userMessage ? extractRequestedDateYmd(userMessage, anchor) : null;
  const requestedIsExtra = Boolean(requestedYmd && !next7Days.some((d) => d.isoDate === requestedYmd));

  const [client, agenda] = await Promise.all([
    identity.verified
      ? loadClientBookings(supabase, identity.phone)
      : Promise.resolve<ClientBookings>({ clienteNome: null, bookings: [] }),
    Promise.all([
      getStudioScheduleConfig(supabase),
      getOccupiedIntervals({
        startDateStr: next7Days[0].isoDate,
        endDateStr: next7Days[next7Days.length - 1].isoDate,
        supabaseClient: supabase,
      }),
      requestedIsExtra && requestedYmd
        ? getOccupiedIntervals({ startDateStr: requestedYmd, supabaseClient: supabase })
        : Promise.resolve<OccupiedInterval[]>([]),
    ]).catch((error: unknown) => {
      logError('[DOROTHY] Agenda indisponível para consulta:', error);
      return null;
    }),
  ]);

  const activeBookingsText = !identity.verified
    ? '- Não disponível no site (somente pelo WhatsApp)'
    : client.bookings.length > 0
      ? client.bookings.map((b) => `- id:${b.id} | ${b.servicoNome} | ${b.diaSemana} ${b.dataBr} ${b.horario}`).join('\n')
      : '- Nenhum';
  const base = { clienteNome: client.clienteNome, activeBookings: client.bookings, activeBookingsText };

  if (!agenda) {
    return {
      ...base,
      agendaDisponivel: false,
      availabilityText:
        'AGENDA INDISPONÍVEL NESTE MOMENTO: não ofereça nem confirme horários. Anote o dia e o horário desejados e diga que a agenda está fora do ar por alguns minutos.',
      requestedDateLine: null,
    };
  }

  const [config, weekBusy, requestedBusy] = agenda;
  const describeDay = (isoDate: string, dayOfWeek: number, busyIntervals: OccupiedInterval[]): string => {
    if ((dayOfWeek === 6 && !config.liberarSabado) || (dayOfWeek === 0 && !config.liberarDomingo)) return 'FECHADO';
    const slots = computeFreeSlots({ isoDate, durationMinutes, config, busyIntervals, now });
    return slots.length === 0 ? 'LOTADO' : slots.map((s) => s.formattedTime).join(', ');
  };

  let requestedDateLine: string | null = null;
  if (requestedYmd) {
    const desc = describeStudioYmd(requestedYmd, TIMEZONE);
    const situacao = describeDay(requestedYmd, desc.dayOfWeek, requestedIsExtra ? requestedBusy : weekBusy);
    requestedDateLine = `DATA SOLICITADA: ${desc.diaSemana}, ${desc.brDate} | ${situacao}`;
  }

  return {
    ...base,
    agendaDisponivel: true,
    availabilityText: next7Days
      .map((day) => `${day.compactLabel}: ${describeDay(day.isoDate, day.dayOfWeek, weekBusy)}`)
      .join('\n'),
    requestedDateLine,
  };
}

// ---------------------------------------------------------------------------
// Operações de escrita (usadas pelas ferramentas do Gemini e pela tag [[ACTION]] do fallback)
// ---------------------------------------------------------------------------

export interface OperationContext {
  supabase: SupabaseClient;
  identity: ClientIdentity;
  catalog: CatalogServiceItem[];
  todayIso: string;
  /** Limita reservas feitas pelo site; ausente no WhatsApp. */
  allowBooking?: () => Promise<boolean>;
}

/**
 * Resultado de uma operação. `reply` é o texto seguro para a cliente, montado a partir do que
 * realmente foi gravado, e nunca a partir do que a IA afirmou.
 */
export interface OperationResult {
  ok: boolean;
  motivo: string;
  reply: string;
  sugestoes?: SuggestedDaySlots | null;
}

const fail = (motivo: string, reply: string, sugestoes?: SuggestedDaySlots | null): OperationResult => ({
  ok: false,
  motivo,
  reply,
  sugestoes,
});

const TECHNICAL_FAILURE_REPLY =
  'Não consegui gravar essa alteração na agenda agora, então nada foi mudado. Pode tentar de novo em alguns minutinhos, por favor?';

function failureReply(motivo: string | undefined, sugestoes?: SuggestedDaySlots | null): string {
  if (!motivo || motivo === 'ERRO_INTERNO' || motivo === 'ERRO_VALIDACAO') return TECHNICAL_FAILURE_REPLY;
  const livres = sugestoes?.horarios.length
    ? ` Em ${sugestoes.diaSemana}, ${sugestoes.data}, tenho ${sugestoes.horarios.slice(0, 3).join(', ')}.`
    : '';
  return `Esse horário não está disponível na agenda.${livres} Qual fica melhor para você?`;
}

type SlotParse = { ok: true; start: Date } | { ok: false; result: OperationResult };

function parseSlot(ctx: OperationContext, date: string | undefined, time: string | undefined): SlotParse {
  const dateYmd = date ? normalizeDateInput(date) : null;
  const timeHm = time ? normalizeTimeInput(time) : null;
  if (!dateYmd || !timeHm) {
    return {
      ok: false,
      result: fail('DATA_INVALIDA', 'Pode me confirmar o dia e o horário certinhos, por favor? (ex.: 22/12 às 14:00)'),
    };
  }
  if (!isWithinDaysAhead(dateYmd, ctx.todayIso, MAX_DAYS_AHEAD)) {
    return {
      ok: false,
      result: fail('DATA_FORA_DA_JANELA', `Consigo agendar de hoje até ${MAX_DAYS_AHEAD} dias à frente. Qual data nesse período fica boa para você?`),
    };
  }
  return { ok: true, start: fromZonedTime(`${dateYmd}T${timeHm}:00`, TIMEZONE) };
}

const firstNameOf = (nome: string) => nome.trim().split(/\s+/)[0] || '';

function bookingSummary(titulo: string, servico: string, start: Date): string {
  const parts = getStudioDateParts(start, TIMEZONE);
  return `${titulo}\n${servico} — ${parts.weekday}, ${parts.brDate} às ${parts.timeHm}\n📍 ${STUDIO_CONFIG.address}`;
}

export async function performCreate(
  ctx: OperationContext,
  args: { clientName?: string; phone?: string; service?: string; date?: string; time?: string; notes?: string }
): Promise<OperationResult> {
  const clientName = (args.clientName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!/\p{L}{2,}/u.test(clientName)) return fail('DADOS_INCOMPLETOS', 'Para reservar, pode me dizer seu nome completo?');

  const contactPhone = ctx.identity.phone || args.phone || '';
  if (!getPhoneSearchVariants(contactPhone).orFilter) {
    return fail('DADOS_INCOMPLETOS', 'Para reservar, pode me informar seu WhatsApp com DDD?');
  }
  const service = findCatalogService(ctx.catalog, args.service);
  if (!service) {
    const lista = ctx.catalog.map((s, i) => `${i + 1}. ${s.nome}`).join('\n');
    return fail('SERVICO_NAO_IDENTIFICADO', `Qual destes procedimentos você gostaria?\n${lista}`);
  }
  const slot = parseSlot(ctx, args.date, args.time);
  if (!slot.ok) return slot.result;

  if (ctx.identity.verified) {
    // "Sim" repetido ou reenvio da mesma mensagem: o horário já é dela, não é conflito.
    const { bookings } = await loadClientBookings(ctx.supabase, contactPhone);
    const same = bookings.find((b) => new Date(b.dataHoraInicio).getTime() === slot.start.getTime());
    if (same) {
      return { ok: true, motivo: 'JA_AGENDADO', reply: bookingSummary('Seu horário já está reservado ✨', same.servicoNome, slot.start) };
    }
  } else {
    const { bookings } = await loadClientBookings(ctx.supabase, contactPhone);
    if (bookings.length >= MAX_WEB_BOOKINGS_PER_PHONE || (ctx.allowBooking && !(await ctx.allowBooking()))) {
      return fail('LIMITE_SITE', `Para concluir este agendamento, fale comigo pelo WhatsApp: https://wa.me/${STUDIO_CONFIG.whatsappNumber} 💕`);
    }
  }

  const otherPhone = args.phone && !phonesMatch(args.phone, contactPhone) ? args.phone.replace(/\D/g, '').slice(0, 15) : '';
  const observacoes = [args.notes?.trim().slice(0, 300), otherPhone && `Outro telefone informado: ${otherPhone}`]
    .filter(Boolean)
    .join(' | ');

  const res = await createAppointmentEvent({
    clienteNome: clientName,
    clienteTelefone: contactPhone,
    servicoNome: service.nome,
    dataHoraInicioIso: slot.start.toISOString(),
    observacoes: observacoes || undefined,
    telefoneVerificado: ctx.identity.verified,
  });
  if (!res.success) return fail(res.motivo || 'ERRO_INTERNO', failureReply(res.motivo, res.sugestoes), res.sugestoes);
  return {
    ok: true,
    motivo: 'CRIADO',
    reply: bookingSummary(`Prontinho, ${firstNameOf(clientName)}! ✨ Agendamento confirmado:`, service.nome, slot.start),
  };
}

/**
 * Encontra o agendamento DA PRÓPRIA cliente. Com mais de um ativo, só aceita o id exato:
 * antes um id desconhecido caía no primeiro da lista e alterava o horário errado.
 */
async function resolveTarget(
  ctx: OperationContext,
  bookingId: string | undefined
): Promise<{ ok: true; target: ActiveAppointmentSummary } | { ok: false; result: OperationResult }> {
  if (!ctx.identity.verified) return { ok: false, result: fail('SOMENTE_WHATSAPP', WEB_MANAGE_REPLY) };
  const { bookings } = await loadClientBookings(ctx.supabase, ctx.identity.phone);
  if (bookings.length === 0) {
    return {
      ok: false,
      result: fail('NAO_ENCONTRADO', 'Não encontrei nenhum horário futuro confirmado neste número. Quer marcar um novo?'),
    };
  }
  const target = bookings.find((b) => b.id === bookingId) ?? (bookings.length === 1 ? bookings[0] : null);
  if (target) return { ok: true, target };
  const lista = bookings.map((b, i) => `${i + 1}. ${b.servicoNome} — ${b.diaSemana}, ${b.dataBr} às ${b.horario}`).join('\n');
  return { ok: false, result: fail('MULTIPLOS_AGENDAMENTOS', `Você tem mais de um horário marcado. Qual deles?\n${lista}`) };
}

export async function performUpdate(
  ctx: OperationContext,
  args: { bookingId?: string; clientName?: string; service?: string; date?: string; time?: string }
): Promise<OperationResult> {
  const found = await resolveTarget(ctx, args.bookingId);
  if (!found.ok) return found.result;
  const { target } = found;

  let start: Date | null = null;
  if (args.date?.trim() || args.time?.trim()) {
    // Só o dia ou só a hora: o que não foi dito continua como está.
    const slot = parseSlot(ctx, args.date?.trim() || target.dataIso, args.time?.trim() || target.horario);
    if (!slot.ok) return slot.result;
    if (slot.start.getTime() !== new Date(target.dataHoraInicio).getTime()) start = slot.start;
  }

  const service = args.service ? findCatalogService(ctx.catalog, args.service) : null;
  if (args.service && !service) return fail('SERVICO_NAO_IDENTIFICADO', 'Qual procedimento do nosso catálogo você prefere?');
  const newService = service && normalizeText(service.nome) !== normalizeText(target.servicoNome) ? service : null;

  const informedName = (args.clientName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const newName = informedName.length >= 2 && normalizeText(informedName) !== normalizeText(target.clienteNome) ? informedName : '';

  if (!start && !newService && !newName) {
    return fail('NADA_A_ALTERAR', 'O que você gostaria de mudar: o dia, o horário ou o procedimento?');
  }

  const res = await updateAppointmentEvent({
    agendamentoId: target.id,
    novoNomeCliente: newName || undefined,
    novoServicoNome: newService?.nome,
    novaDataHoraInicioIso: start?.toISOString(),
  });
  if (!res.success) return fail(res.motivo || 'ERRO_INTERNO', failureReply(res.motivo, res.sugestoes), res.sugestoes);
  return {
    ok: true,
    motivo: 'ALTERADO',
    reply: bookingSummary(
      `Prontinho, ${firstNameOf(res.clienteNome || target.clienteNome)}! ✨ Agendamento atualizado:`,
      res.servicoNome || target.servicoNome,
      new Date(res.dataHoraInicio || target.dataHoraInicio)
    ),
  };
}

export async function performCancel(
  ctx: OperationContext,
  args: { bookingId?: string; reason?: string }
): Promise<OperationResult> {
  const found = await resolveTarget(ctx, args.bookingId);
  if (!found.ok) return found.result;
  const { target } = found;
  const res = await cancelAppointmentEvent({ agendamentoId: target.id, motivo: args.reason?.trim().slice(0, 200) });
  if (!res.success) return fail('ERRO_INTERNO', TECHNICAL_FAILURE_REPLY);
  const nome = firstNameOf(target.clienteNome);
  return {
    ok: true,
    motivo: 'CANCELADO',
    reply: `Pronto${nome ? `, ${nome}` : ''}. Seu horário de ${target.servicoNome} (${target.dataBr} às ${target.horario}) foi cancelado. Quando quiser remarcar, é só chamar! 🌸`,
  };
}

// ---------------------------------------------------------------------------
// Tag [[ACTION:{...}]] do fallback sem ferramentas
// ---------------------------------------------------------------------------

interface DorothyActionPayload {
  type: string;
  clientName?: unknown;
  phone?: unknown;
  service?: unknown;
  date?: unknown;
  time?: unknown;
  bookingId?: unknown;
  reason?: unknown;
}

export function stripDorothyActionTags(text: string): string {
  return text
    .replace(ACTION_TAG_REGEX, '')
    .replace(/\[\[ACTION:[\s\S]*$/i, '') // tag cortada no meio pelo limite de tokens
    .trim();
}

function extractLastActionPayload(text: string): DorothyActionPayload | null {
  for (const match of Array.from(text.matchAll(ACTION_TAG_REGEX)).reverse()) {
    try {
      const parsed = JSON.parse(match[1].trim()) as DorothyActionPayload;
      if (parsed && typeof parsed.type === 'string') return parsed;
    } catch {
      console.error('[DOROTHY] Tag ACTION com JSON inválido.');
    }
  }
  return null;
}

/** Executa a tag [[ACTION]] da resposta, se houver. Devolve null quando não há ação a executar. */
export async function executeDorothyActionIfPresent(
  ctx: OperationContext,
  rawReply: string
): Promise<OperationResult | null> {
  const action = extractLastActionPayload(rawReply);
  if (!action) return null;

  const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const type = action.type.toUpperCase().replace(/_BOOKING$/, '');
  try {
    if (type === 'CREATE') {
      return await performCreate(ctx, {
        clientName: str(action.clientName),
        phone: str(action.phone),
        service: str(action.service),
        date: str(action.date),
        time: str(action.time),
      });
    }
    if (type === 'UPDATE') {
      return await performUpdate(ctx, {
        bookingId: str(action.bookingId),
        clientName: str(action.clientName),
        service: str(action.service),
        date: str(action.date),
        time: str(action.time),
      });
    }
    if (type === 'CANCEL') {
      return await performCancel(ctx, { bookingId: str(action.bookingId), reason: str(action.reason) });
    }
  } catch (error) {
    logError(`[DOROTHY] Falha ao executar ${type}:`, error);
    return fail('ERRO_INTERNO', TECHNICAL_FAILURE_REPLY);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Verificações sobre o texto da conversa
// ---------------------------------------------------------------------------

const DONE_CLAIM =
  /\b(prontinho|agendei|marquei|reservei|remarquei|reagendei|cancelei|desmarquei)\b|\b(agendamento|horario|reserva|procedimento|atendimento)\b[^.!?\n]{0,60}\b(esta|foi|ficou|fica)\s+(confirmad|agendad|marcad|reservad|reagendad|remarcad|cancelad|desmarcad|alterad|atualizad)|\b(agendamento|horario|reserva)\s+(confirmad|realizad|concluid|cancelad|reagendad|remarcad)/;

/**
 * A IA afirma que gravou/alterou/cancelou algo? Só vale quando nenhuma ação foi executada no turno.
 * Informar um horário que a cliente realmente tem (data e hora conferem) não é falsa confirmação.
 */
export function claimsUnexecutedAction(reply: string, activeBookings: ActiveAppointmentSummary[]): boolean {
  for (const sentence of reply.split(/(?<=[.!?])\s+|\n+/)) {
    const text = normalizeText(sentence);
    const claim = DONE_CLAIM.exec(text);
    if (!claim || /\?\s*$/.test(text)) continue;
    const upToClaim = text.slice(0, claim.index + claim[0].length);
    if (/\b(nao|ainda|assim que|quando|apos|depois|se)\b/.test(upToClaim)) continue;
    const isCancelClaim = /cancel|desmarc/.test(text);
    const describesRealBooking = activeBookings.some(
      (b) => reply.includes(b.horario) && (reply.includes(b.dataBr.slice(0, 5)) || /\b(hoje|amanha)\b/.test(normalizeText(reply)))
    );
    if (isCancelClaim || !describesRealBooking) return true;
  }
  return false;
}

/**
 * Troca uma resposta só numérica ("1", "2.") pelo texto da opção do último menu enviado,
 * para lembretes e listas numeradas serem entendidos.
 */
export function expandMenuReply(userText: string, lastAssistantText: string | undefined): string {
  const choice = userText.trim().match(/^(?:opcao|opção)?\s*(\d{1,2})\s*[.)]?$/i)?.[1];
  if (!choice || !lastAssistantText) return userText;
  const option = lastAssistantText
    .split('\n')
    .map((line) => line.replace(/[*_]/g, '').trim().match(/^(\d{1,2})\s*[-–.)]\s*(.+)$/))
    .find((m) => m && Number(m[1]) === Number(choice));
  return option ? option[2].trim() : userText;
}
