import { google, calendar_v3 } from 'googleapis';
import { getSupabaseServerClient } from './supabase';
import { STUDIO_CONFIG } from './constants';
import { isWeekend, isSameDay, parseISO, addMinutes, setHours, setMinutes, isBefore, isAfter, format } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';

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

  // Corrige quebras de linha em formato escapado do .env
  privateKey = privateKey.replace(/\\n/g, '\n');

  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ['https://www.googleapis.com/auth/calendar'],
  });

  return google.calendar({ version: 'v3', auth });
}

export interface TimeSlot {
  start: string; // ISO String (ex: 2026-11-27T09:00:00-03:00)
  end: string;
  formattedTime: string; // ex: "09:00"
}

/**
 * Consulta horários disponíveis considerando:
 * 1. Regra de final de semana (sáb/dom não permite agendamento no mesmo dia)
 * 2. Bloqueios e compromissos existentes no Google Calendar (SEM expor motivos pessoais)
 * 3. Horário comercial oficial do MA Studio Beauty (08:00 às 19:00)
 */
export async function getAvailableSlots(
  targetDateStr: string, // YYYY-MM-DD
  durationMinutes: number = 60
): Promise<{ success: boolean; slots: TimeSlot[]; message?: string }> {
  try {
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    if (!calendarId) {
      return { success: false, slots: [], message: 'ID da Agenda não configurado.' };
    }

    const calendar = getCalendarClient();
    const nowUtc = new Date();
    const nowInStudio = toZonedTime(nowUtc, TIMEZONE);

    // Início e fim do dia no fuso do estúdio
    const [year, month, day] = targetDateStr.split('-').map(Number);
    const dayStartStudio = new Date(year, month - 1, day, STUDIO_CONFIG.scheduleHours.start, 0, 0);
    const dayEndStudio = new Date(year, month - 1, day, STUDIO_CONFIG.scheduleHours.end, 0, 0);

    // REQ-06: Regra de fim de semana - bloqueia agendamento no mesmo dia em sábado ou domingo
    const isTargetWeekend = isWeekend(dayStartStudio);
    const isToday = isSameDay(dayStartStudio, nowInStudio);

    if (isTargetWeekend && isToday) {
      return {
        success: true,
        slots: [],
        message: 'Para finais de semana (sábados e domingos), agendamentos devem ser realizados com antecedência prévia.',
      };
    }

    // Converte limites do dia para UTC para a chamada da Google Calendar API
    const timeMin = fromZonedTime(dayStartStudio, TIMEZONE).toISOString();
    const timeMax = fromZonedTime(dayEndStudio, TIMEZONE).toISOString();

    // Busca eventos existentes no Google Calendar
    const eventsResponse = await calendar.events.list({
      calendarId,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
    });

    const busyIntervals: { start: Date; end: Date }[] = [];

    // Mapeia eventos ocupados sem expor os títulos/motivos da cliente
    (eventsResponse.data.items || []).forEach((event) => {
      if (event.start?.dateTime && event.end?.dateTime) {
        busyIntervals.push({
          start: new Date(event.start.dateTime),
          end: new Date(event.end.dateTime),
        });
      }
    });

    // Gera slots candidatos de 30 em 30 minutos
    const slots: TimeSlot[] = [];
    let currentSlotStart = new Date(dayStartStudio);

    while (true) {
      const currentSlotEnd = addMinutes(currentSlotStart, durationMinutes);

      // Não pode ultrapassar o horário de encerramento do salão
      if (isAfter(currentSlotEnd, dayEndStudio)) {
        break;
      }

      // Converte o slot candidate para comparação em data global/fuso
      const slotStartUtc = fromZonedTime(currentSlotStart, TIMEZONE);
      const slotEndUtc = fromZonedTime(currentSlotEnd, TIMEZONE);

      // Se for para hoje, o horário não pode ser no passado
      if (isBefore(slotStartUtc, nowUtc)) {
        currentSlotStart = addMinutes(currentSlotStart, STUDIO_CONFIG.slotIntervalMinutes);
        continue;
      }

      // Verifica se há colisão com qualquer intervalo ocupado
      const hasConflict = busyIntervals.some((busy) => {
        // Colisão se: slotStart < busyEnd E slotEnd > busyStart
        return isBefore(slotStartUtc, busy.end) && isAfter(slotEndUtc, busy.start);
      });

      if (!hasConflict) {
        slots.push({
          start: slotStartUtc.toISOString(),
          end: slotEndUtc.toISOString(),
          formattedTime: format(currentSlotStart, 'HH:mm'),
        });
      }

      currentSlotStart = addMinutes(currentSlotStart, STUDIO_CONFIG.slotIntervalMinutes);
    }

    return {
      success: true,
      slots,
    };
  } catch (error: any) {
    console.error('Erro ao buscar horários disponíveis no Google Calendar:', error);
    return {
      success: false,
      slots: [],
      message: error?.message || 'Falha ao consultar disponibilidade na agenda.',
    };
  }
}

/**
 * Cria agendamento sincronizado no Google Calendar e persiste no Supabase
 */
export async function createAppointmentEvent(params: {
  clienteNome: string;
  clienteTelefone: string;
  servicoNome: string;
  dataHoraInicioIso: string;
  duracaoMinutos: number;
  observacoes?: string;
}): Promise<{ success: boolean; eventId?: string; agendamentoId?: string; error?: string }> {
  try {
    const calendar = getCalendarClient();
    const calendarId = process.env.GOOGLE_CALENDAR_ID;
    const supabase = getSupabaseServerClient();

    const startDateTime = new Date(params.dataHoraInicioIso);
    if (Number.isNaN(startDateTime.getTime())) {
      throw new Error('Data/hora de início inválida.');
    }

    // 1. Localizar o serviço no banco (correspondência exata ou única — nunca "o primeiro que contém o texto")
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
      throw new Error(
        `Serviço "${params.servicoNome}" não identificado com exatidão. Peça à cliente para escolher um dos 6 serviços do catálogo.`
      );
    }

    // A duração vem do BANCO (e não do que a IA enviou), para não bloquear tempo errado na agenda.
    const duracaoMinutos = servico.duracao_minutos;
    const endDateTime = addMinutes(startDateTime, duracaoMinutos);

    // 2. Revalidar o horário NO SERVIDOR: expediente, passado, fim de semana no mesmo dia e conflitos.
    //    Antes essas regras só existiam no prompt da IA e podiam ser ignoradas.
    const dataLocal = format(toZonedTime(startDateTime, TIMEZONE), 'yyyy-MM-dd');
    const disponibilidade = await getAvailableSlots(dataLocal, duracaoMinutos);
    if (!disponibilidade.success) {
      throw new Error(disponibilidade.message || 'Não foi possível validar a disponibilidade da agenda.');
    }
    const horarioLivre = disponibilidade.slots.some(
      (slot) => new Date(slot.start).getTime() === startDateTime.getTime()
    );
    if (!horarioLivre) {
      throw new Error('Esse horário não está mais disponível. Consulte os horários livres novamente e ofereça outra opção.');
    }

    // 3. Obter ou cadastrar cliente no Supabase
    let clienteId: string;
    const { data: clienteExistente } = await supabase
      .from('clientes')
      .select('id')
      .eq('telefone', params.clienteTelefone)
      .maybeSingle();

    if (clienteExistente) {
      clienteId = clienteExistente.id;
    } else {
      const { data: novoCliente, error: errCliente } = await supabase
        .from('clientes')
        .insert({
          telefone: params.clienteTelefone,
          nome: params.clienteNome,
        })
        .select('id')
        .single();

      if (errCliente || !novoCliente) {
        throw new Error(`Erro ao cadastrar cliente: ${errCliente?.message}`);
      }
      clienteId = novoCliente.id;
    }

    const servicoId = servico.id;

    // 4. Criar evento no Google Calendar
    const eventDescription = [
      `Procedimento: ${params.servicoNome}`,
      `Cliente: ${params.clienteNome}`,
      `Telefone/WhatsApp: ${params.clienteTelefone}`,
      `Local: ${STUDIO_CONFIG.name} (${STUDIO_CONFIG.city}/RS)`,
      params.observacoes ? `Observações: ${params.observacoes}` : '',
      `Agendado via: Concierge IA (Marks AI)`,
    ].filter(Boolean).join('\n');

    const calendarResponse = await calendar.events.insert({
      calendarId,
      requestBody: {
        summary: `MA Studio: ${params.servicoNome} - ${params.clienteNome}`,
        description: eventDescription,
        location: `${STUDIO_CONFIG.name}, ${STUDIO_CONFIG.address}`,
        start: {
          dateTime: startDateTime.toISOString(),
          timeZone: TIMEZONE,
        },
        end: {
          dateTime: endDateTime.toISOString(),
          timeZone: TIMEZONE,
        },
      },
    });

    const googleEventId = calendarResponse.data.id || null;

    // 5. Salvar agendamento no Supabase
    const { data: agendamento, error: errAgendamento } = await supabase
      .from('agendamentos')
      .insert({
        cliente_id: clienteId,
        servico_id: servicoId,
        google_event_id: googleEventId,
        data_hora_inicio: startDateTime.toISOString(),
        data_hora_fim: endDateTime.toISOString(),
        status: 'confirmado',
        observacoes: params.observacoes,
      })
      .select('id')
      .single();

    if (errAgendamento || !agendamento) {
      // Desfaz o evento criado na agenda para não deixar horário "fantasma" bloqueado.
      if (googleEventId && calendarId) {
        try {
          await calendar.events.delete({ calendarId, eventId: googleEventId });
        } catch (rollbackErr) {
          console.error('Falha ao desfazer evento do Google Calendar após erro no banco:', rollbackErr);
        }
      }
      throw new Error(`Erro ao salvar agendamento no banco: ${errAgendamento?.message}`);
    }

    return {
      success: true,
      eventId: googleEventId || undefined,
      agendamentoId: agendamento.id,
    };
  } catch (error: any) {
    console.error('Erro em createAppointmentEvent:', error);
    return {
      success: false,
      error: error?.message || 'Falha ao agendar compromisso.',
    };
  }
}

/**
 * Reagenda compromisso no Google Calendar e atualiza Supabase
 */
export async function rescheduleAppointmentEvent(params: {
  agendamentoId: string;
  novaDataHoraInicioIso: string;
  duracaoMinutos: number;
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

    if (!agendamento) {
      throw new Error('Agendamento não encontrado no banco.');
    }

    const startDateTime = new Date(params.novaDataHoraInicioIso);
    const endDateTime = addMinutes(startDateTime, params.duracaoMinutos);

    if (agendamento.google_event_id && calendarId) {
      await calendar.events.patch({
        calendarId,
        eventId: agendamento.google_event_id,
        requestBody: {
          start: {
            dateTime: startDateTime.toISOString(),
            timeZone: TIMEZONE,
          },
          end: {
            dateTime: endDateTime.toISOString(),
            timeZone: TIMEZONE,
          },
        },
      });
    }

    await supabase
      .from('agendamentos')
      .update({
        data_hora_inicio: startDateTime.toISOString(),
        data_hora_fim: endDateTime.toISOString(),
        status: 'confirmado',
        lembrete_24h_enviado: false,
        lembrete_2h_enviado: false,
      })
      .eq('id', params.agendamentoId);

    return { success: true };
  } catch (error: any) {
    console.error('Erro em rescheduleAppointmentEvent:', error);
    return { success: false, error: error?.message };
  }
}

/**
 * Cancela compromisso e remove/cancela evento na agenda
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

    await supabase
      .from('agendamentos')
      .update({
        status: 'cancelado',
        observacoes: params.motivo ? `Cancelado. Motivo: ${params.motivo}` : 'Cancelado pelo cliente/sistema',
      })
      .eq('id', params.agendamentoId);

    return { success: true };
  } catch (error: any) {
    console.error('Erro em cancelAppointmentEvent:', error);
    return { success: false, error: error?.message };
  }
}
