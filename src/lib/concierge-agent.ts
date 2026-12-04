import { google } from '@ai-sdk/google';
import { generateText, tool } from 'ai';
import { z } from 'zod';
import { getAvailableSlots, createAppointmentEvent, rescheduleAppointmentEvent, cancelAppointmentEvent } from './google-calendar';
import { STUDIO_CONFIG, OFFICIAL_SERVICES } from './constants';
import { getSupabaseServerClient } from './supabase';

const SYSTEM_PROMPT = `
Você é a Concierge Digital de Alto Padrão do MA Studio Beauty, fundado e liderado pela nail designer e especialista Maria Aparecida da Silva (Cida), localizado no coração de Manoel Viana, Rio Grande do Sul.

Seu tom é acolhedor, refinado, empático, seguro e elegante ("luxo aveludado"), condizente com um salão boutique exclusivo.
Você atende via WhatsApp e deve falar em Português do Brasil com naturalidade impecável.

SEUS PRINCIPAIS OBJETIVOS:
1. Tirar dúvidas sobre os 6 serviços oficiais do catálogo:
   - 1. Esmaltação Tradicional / Gel (60 min)
   - 2. Blindagem (75 min)
   - 3. Banho de Gel (90 min - elegível manutenção)
   - 4. Alongamento Molde F1 e Soft Gel (120 min - elegível manutenção)
   - 5. Manutenção Especializada (90 min)
   - 6. Plástica e Spa dos Pés (75 min)
2. Consultar horários livres usando a ferramenta 'consultarHorariosLivres' e propor opções claras.
3. Concluir agendamentos com 'criarAgendamento' assim que o cliente confirmar o serviço, data, horário e nome completo.
4. Auxiliar em cancelamentos e reagendamentos usando as ferramentas dedicadas.

GUARDRAILS E REGRAS INEGOCIÁVEIS:
- COMPATIBILIDADE WHATSAPP IOS: NUNCA use sintaxe de botões interativos legados. Utilize SEMPRE linguagem natural limpa e menus numéricos objetivos ('1', '2', '3') se precisar oferecer escolhas.
- SÁBADOS E DOMINGOS: Finais de semana não permitem agendamento no mesmo dia; informe delicadamente que para finais de semana o atendimento exige agendamento com antecedência mínima.
- PRIVACIDADE DA PROPRIETÁRIA: NUNCA mencione o motivo pelo qual um horário está ocupado. Apenas diga se o horário está vago ou ocupado.
- SEM TAXA DE RESERVA: O MA Studio Beauty não exige adiantamento ou taxa de reserva para clientes habituais. O pagamento é realizado diretamente no salão.
- LOCALIZAÇÃO: Ao confirmar qualquer agendamento, SEMPRE envie o endereço do estúdio em Manoel Viana/RS com votos de boas-vindas.
- HUMAN HANDOFF: Se a cliente solicitar falar diretamente com a Maria Aparecida ou relatar um problema complexo, seja gentil e informe que a Maria Aparecida responderá pessoalmente em instantes.
`;

export async function processConciergeMessage(params: {
  userPhone: string;
  userName?: string;
  userMessage: string;
  conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
}): Promise<string> {
  const { userPhone, userName, userMessage, conversationHistory } = params;

  // Monta histórico de mensagens no formato exigido pela Vercel AI SDK
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    ...conversationHistory.slice(-8), // últimas 8 mensagens para manter contexto sem estourar tokens
    { role: 'user', content: userMessage },
  ];

  try {
    const result = await generateText({
      model: google('gemini-3.5-flash-lite'),
      system: SYSTEM_PROMPT,
      messages,
      tools: {
        consultarHorariosLivres: tool({
          description: 'Consulta os horários disponíveis na agenda do estúdio para uma data específica (formato YYYY-MM-DD).',
          parameters: z.object({
            data: z.string().describe('Data no formato YYYY-MM-DD (ex: 2026-11-28)'),
            duracaoMinutos: z.number().default(60).describe('Duração prevista do procedimento em minutos'),
          }),
          execute: async ({ data, duracaoMinutos }) => {
            const res = await getAvailableSlots(data, duracaoMinutos);
            if (!res.success) {
              return { status: 'erro', mensagem: res.message || 'Horários indisponíveis para esta data.' };
            }
            if (res.slots.length === 0) {
              return { status: 'sem_vagas', mensagem: res.message || 'Não há horários disponíveis nesta data.' };
            }
            return {
              status: 'disponivel',
              horarios: res.slots.map((s) => s.formattedTime),
            };
          },
        }),

        criarAgendamento: tool({
          description: 'Efetiva o agendamento no Google Calendar e no banco de dados do MA Studio Beauty.',
          parameters: z.object({
            nomeCliente: z.string().describe('Nome do cliente'),
            nomeServico: z.string().describe('Nome exato do serviço solicitado'),
            dataHoraInicioIso: z.string().describe('Data e hora de início no formato ISO (ex: 2026-11-28T14:00:00-03:00)'),
            duracaoMinutos: z.number().describe('Duração do serviço em minutos'),
            observacoes: z.string().optional().describe('Observações ou preferências da cliente'),
          }),
          execute: async ({ nomeCliente, nomeServico, dataHoraInicioIso, duracaoMinutos, observacoes }) => {
            const res = await createAppointmentEvent({
              clienteNome: nomeCliente || userName || 'Cliente WhatsApp',
              clienteTelefone: userPhone,
              servicoNome: nomeServico,
              dataHoraInicioIso,
              duracaoMinutos,
              observacoes,
            });

            if (!res.success) {
              return { status: 'erro', mensagem: res.error || 'Não foi possível confirmar o agendamento.' };
            }

            return {
              status: 'confirmado',
              agendamentoId: res.agendamentoId,
              mensagem: 'Agendamento confirmado com sucesso na agenda oficial.',
            };
          },
        }),

        cancelarAgendamento: tool({
          description: 'Cancela o próximo agendamento futuro confirmado da cliente que está conversando (identificada pelo telefone do WhatsApp).',
          parameters: z.object({
            motivo: z.string().optional().describe('Motivo do cancelamento informado pelo cliente'),
          }),
          execute: async ({ motivo }) => {
            const supabase = getSupabaseServerClient();
            // Busca o agendamento futuro ativo desse cliente
            // IMPORTANTE: filtra pelo telefone de quem está conversando. Antes não havia filtro
            // e a IA cancelava o próximo horário de QUALQUER cliente do estúdio.
            const { data: agendamento } = await supabase
              .from('agendamentos')
              .select('id, data_hora_inicio, servicos(nome), clientes!inner(telefone)')
              .eq('clientes.telefone', userPhone)
              .eq('status', 'confirmado')
              .gte('data_hora_inicio', new Date().toISOString())
              .order('data_hora_inicio', { ascending: true })
              .limit(1)
              .maybeSingle();

            if (!agendamento) {
              return { status: 'nao_encontrado', mensagem: 'Nenhum agendamento futuro confirmado foi localizado para este telefone.' };
            }

            const res = await cancelAppointmentEvent({
              agendamentoId: agendamento.id,
              motivo,
            });

            if (res.success) {
              return { status: 'cancelado', mensagem: 'O horário foi desmarcado com sucesso na agenda.' };
            }
            return { status: 'erro', mensagem: res.error || 'Falha ao cancelar o agendamento.' };
          },
        }),
      },
      maxSteps: 4, // Permite encadeamento de chamadas de ferramentas se necessário
    });

    return result.text;
  } catch (error: any) {
    console.error('Erro no agente Concierge:', error);
    return `Olá! Estamos finalizando os preparativos no ${STUDIO_CONFIG.name}. Para agendamento imediato, a Maria Aparecida poderá atendê-la pessoalmente em instantes por este mesmo WhatsApp. Se preferir, qual procedimento você gostaria de realizar?`;
  }
}
