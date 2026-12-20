import type { SupabaseClient } from '@supabase/supabase-js';
import { subDays, subHours } from 'date-fns';
import { fromZonedTime } from 'date-fns-tz';
import { hasInvitesOff, recordOutgoingMessage } from './chat-sessions';
import { STUDIO_CONFIG } from './constants';
import { getStudioDateParts } from './date-anchor';
import { sendWhatsAppMessage } from './evolution';
import { logError } from './log-safe';

const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const DAY_MS = 24 * 60 * 60 * 1000;

type Rel<T> = T | T[] | null;
type SentFlag = 'lembrete_24h_enviado' | 'lembrete_2h_enviado' | 'avaliacao_enviada' | 'convite_manutencao_enviado';

interface BookingRow {
  id: string;
  cliente_id: string;
  data_hora_inicio: string;
  data_hora_fim: string;
  clientes: Rel<{ nome: string; telefone: string }>;
  servicos: Rel<{ nome: string; elegivel_manutencao: boolean }>;
}

export interface RoutineResult {
  enviados: number;
  falhas: number;
}

const BOOKING_FIELDS =
  'id, cliente_id, data_hora_inicio, data_hora_fim, clientes(nome, telefone), servicos(nome, elegivel_manutencao)';

function one<T>(rel: Rel<T>): T | null {
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

/** Tira quem pediu para não receber convites e avaliações. Lembretes de horário não passam por aqui. */
async function withoutOptOuts(supabase: SupabaseClient, rows: BookingRow[]): Promise<BookingRow[]> {
  const allowed: BookingRow[] = [];
  for (const row of rows) {
    const telefone = one(row.clientes)?.telefone;
    if (telefone && !(await hasInvitesOff(supabase, telefone))) allowed.push(row);
  }
  return allowed;
}

/**
 * Envia uma mensagem por agendamento, sem repetir: a marca é gravada antes do envio (só um processo
 * consegue) e desfeita se o WhatsApp recusar. A mensagem entra no histórico da conversa.
 */
async function sendOncePerBooking(
  supabase: SupabaseClient,
  rows: BookingRow[],
  flag: SentFlag,
  buildText: (row: BookingRow, nome: string, servico: string) => string
): Promise<RoutineResult> {
  const result: RoutineResult = { enviados: 0, falhas: 0 };
  for (const row of rows) {
    const cliente = one(row.clientes);
    if (!cliente?.telefone) continue;

    const { data: claimed, error } = await supabase
      .from('agendamentos')
      .update({ [flag]: true })
      .eq('id', row.id)
      .eq(flag, false)
      .select('id');
    if (error) {
      logError(`[ROTINA] Falha ao marcar ${flag}:`, error);
      result.falhas++;
      continue;
    }
    if (!claimed?.length) continue;

    const text = buildText(row, cliente.nome || 'Cliente', one(row.servicos)?.nome || 'seu procedimento');
    const sent = await sendWhatsAppMessage(cliente.telefone, text);
    if (sent.success) {
      result.enviados++;
      await recordOutgoingMessage(supabase, cliente.telefone, text, sent.jidPhone);
    } else {
      result.falhas++;
      const { error: undoErr } = await supabase.from('agendamentos').update({ [flag]: false }).eq('id', row.id);
      if (undoErr) logError(`[ROTINA] Falha ao desfazer ${flag}:`, undoErr);
    }
  }
  return result;
}

const studioTime = (isoDate: string, time: string) => fromZonedTime(`${isoDate}T${time}`, TIMEZONE).toISOString();

async function loadPendingReminders(supabase: SupabaseClient, flag: SentFlag, from: string, until: string) {
  const { data, error } = await supabase
    .from('agendamentos')
    .select(BOOKING_FIELDS)
    .eq('status', 'confirmado')
    .eq(flag, false)
    .gte('data_hora_inicio', from)
    .lt('data_hora_inicio', until)
    .order('data_hora_inicio', { ascending: true });
  if (error) throw new Error(`Erro ao buscar lembretes: ${error.message}`);
  return (data || []) as unknown as BookingRow[];
}

/** Lembrete do dia. Às 07:00 (`onlyMorning`) saem os da manhã; na rotina das 10:00, o restante. */
export async function sendTodayReminders(
  supabase: SupabaseClient,
  options: { onlyMorning: boolean }
): Promise<RoutineResult> {
  const now = new Date();
  const today = getStudioDateParts(now, TIMEZONE).isoDate;
  const tomorrow = getStudioDateParts(new Date(now.getTime() + DAY_MS), TIMEZONE).isoDate;
  const until = options.onlyMorning ? studioTime(today, '12:00:00') : studioTime(tomorrow, '00:00:00');
  const rows = await loadPendingReminders(supabase, 'lembrete_2h_enviado', now.toISOString(), until);
  return sendOncePerBooking(supabase, rows, 'lembrete_2h_enviado', (row, nome, servico) => {
    const { timeHm } = getStudioDateParts(new Date(row.data_hora_inicio), TIMEZONE);
    return `Oi, *${nome}*! Tudo pronto para o seu atendimento de *${servico}* hoje às *${timeHm}* no *${STUDIO_CONFIG.name}*.\n\n📍 Endereço: ${STUDIO_CONFIG.address}\n\nResponda com o número:\n1 - *Confirmar Presença*\n2 - *Preciso Cancelar ou Reagendar*\n\nAté logo! ✨`;
  });
}

export async function sendTomorrowReminders(supabase: SupabaseClient): Promise<RoutineResult> {
  const now = Date.now();
  const dayAt = (days: number) => getStudioDateParts(new Date(now + days * DAY_MS), TIMEZONE);
  const tomorrow = dayAt(1);
  const rows = await loadPendingReminders(
    supabase,
    'lembrete_24h_enviado',
    studioTime(tomorrow.isoDate, '00:00:00'),
    studioTime(dayAt(2).isoDate, '00:00:00')
  );
  return sendOncePerBooking(supabase, rows, 'lembrete_24h_enviado', (row, nome, servico) => {
    const { timeHm } = getStudioDateParts(new Date(row.data_hora_inicio), TIMEZONE);
    return `Olá, *${nome}*! ✨\n\nPassando para lembrar do seu horário de *${servico}* no *${STUDIO_CONFIG.name}* amanhã (${tomorrow.brDate.slice(0, 5)}) às *${timeHm}*.\n\nPor gentileza, responda com o número:\n1 - *Confirmar Presença*\n2 - *Preciso Cancelar ou Reagendar*\n\nEstamos ansiosas para receber você! 🌸`;
  });
}

/** Encerra os atendimentos que já passaram, mesmo com o WhatsApp desconectado. */
export async function finishPastBookings(supabase: SupabaseClient): Promise<number> {
  const { data, error } = await supabase
    .from('agendamentos')
    .update({ status: 'concluido' })
    .eq('status', 'confirmado')
    .lt('data_hora_fim', new Date().toISOString())
    .select('id');
  if (error) throw new Error(`Erro ao concluir atendimentos: ${error.message}`);
  return data?.length ?? 0;
}

export async function sendReviewRequests(supabase: SupabaseClient): Promise<RoutineResult> {
  const now = new Date();
  const { data, error } = await supabase
    .from('agendamentos')
    .select(BOOKING_FIELDS)
    .in('status', ['confirmado', 'concluido'])
    .eq('avaliacao_enviada', false)
    .gte('data_hora_fim', subHours(now, 48).toISOString())
    .lte('data_hora_fim', now.toISOString());
  if (error) throw new Error(`Erro ao buscar avaliações: ${error.message}`);

  // A Vercel usa GOOGLE_REVIEW_URL; o .env.example antigo falava em GOOGLE_REVIEW_LINK.
  const reviewUrl = process.env.GOOGLE_REVIEW_URL || process.env.GOOGLE_REVIEW_LINK || STUDIO_CONFIG.googleReviewUrl;
  return sendOncePerBooking(
    supabase,
    await withoutOptOuts(supabase, (data || []) as unknown as BookingRow[]),
    'avaliacao_enviada',
    (_row, nome) =>
      `Olá, *${nome}*! Esperamos que tenha amado sua experiência no *${STUDIO_CONFIG.name}* com a Maria Aparecida! ✨\n\nSua opinião é fundamental para nós. Se puder deixar uma rápida avaliação no Google, ficaríamos imensamente felizes:\n⭐ ${reviewUrl}\n\nMuito obrigada pelo carinho e preferência! 💖`
  );
}

/**
 * Convite de manutenção de 18 a 28 dias após gel, Molde F1 ou Soft Gel. A folga de 10 dias cobre
 * rotinas perdidas. Quem já voltou ou já tem novo horário não recebe.
 */
export async function sendMaintenanceInvites(supabase: SupabaseClient): Promise<RoutineResult> {
  const now = new Date();
  const { data, error } = await supabase
    .from('agendamentos')
    .select(BOOKING_FIELDS)
    .in('status', ['confirmado', 'concluido'])
    .eq('convite_manutencao_enviado', false)
    .gte('data_hora_fim', subDays(now, 28).toISOString())
    .lte('data_hora_fim', subDays(now, 18).toISOString());
  if (error) throw new Error(`Erro ao buscar manutenções: ${error.message}`);

  const eligible = ((data || []) as unknown as BookingRow[]).filter((r) => one(r.servicos)?.elegivel_manutencao);
  if (eligible.length === 0) return { enviados: 0, falhas: 0 };

  const { data: later, error: laterErr } = await supabase
    .from('agendamentos')
    .select('cliente_id, data_hora_inicio')
    .in('cliente_id', [...new Set(eligible.map((r) => r.cliente_id))])
    .neq('status', 'cancelado');
  if (laterErr) throw new Error(`Erro ao buscar retornos: ${laterErr.message}`);

  const rows = eligible.filter(
    (r) =>
      !(later || []).some(
        (l) => l.cliente_id === r.cliente_id && new Date(l.data_hora_inicio as string) > new Date(r.data_hora_inicio)
      )
  );
  return sendOncePerBooking(supabase, await withoutOptOuts(supabase, rows), 'convite_manutencao_enviado', (row, nome, servico) => {
    const dias = Math.floor((now.getTime() - new Date(row.data_hora_fim).getTime()) / DAY_MS);
    return `Olá, *${nome}*! ✨\n\nJá se passaram ${dias} dias desde o seu procedimento de *${servico}* no *${STUDIO_CONFIG.name}*.\n\nPara preservar a estrutura e a saúde das suas unhas naturais, este é o momento ideal para a sua *Manutenção Especializada*!\n\nDeseja consultar os horários disponíveis para esta semana?\n1 - *Sim, quero ver horários de manutenção*\n2 - *Ainda não*`;
  });
}
