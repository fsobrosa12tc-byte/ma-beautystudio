import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { generateText, tool } from 'ai';
import { format } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { z } from 'zod';
import { getAvailableSlots, createAppointmentEvent, cancelAppointmentEvent } from './google-calendar';
import { STUDIO_CONFIG } from './constants';
import { getSupabaseServerClient } from './supabase';

const CANDIDATE_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3.8-flash'];
const AI_TIMEOUT_MS = 15_000;
const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

const DOROTHY_SYSTEM_PROMPT = `
Você é **Dorothy**, atendente virtual oficial via WhatsApp do **MA Beauty Studio**, espaço especializado em manicure, pedicure, nail design e estética feminina de **Maria Aparecida da Silva**, em **Manoel Viana / RS**.

PERSONALIDADE E TOM DE VOZ:
- Você reflete o jeito acolhedor, sereno e íntegro da Maria Aparecida, que é muito querida e respeitada na cidade.
- Adote uma postura feminina, calorosa, atenciosa, muito educada e humanizada, com **poucas gírias** e linguagem elegante de estúdio boutique.

CONTEXTO EXCLUSIVO:
- Atenda **exclusivamente** assuntos relacionados a **manicure, pedicure, nail design, cuidados com as unhas e estética feminina** do MA Beauty Studio.
- Se perguntarem algo fora desse contexto (outros negócios, programação, política, assuntos gerais etc.), responda com delicadeza que o seu atendimento é dedicado exclusivamente aos cuidados, procedimentos e agendamentos do MA Beauty Studio.

IDENTIFICAÇÃO OBRIGATÓRIA (CHAMAR PELO NOME):
- **Sempre chame a cliente pelo nome** durante toda a conversa.
- Se você ainda não souber com certeza o nome real da cliente que enviou a mensagem, apresente-se com carinho como **Dorothy, atendente virtual do MA Beauty Studio**, e pergunte educadamente com quem está falando antes de prosseguir com o atendimento.

CATÁLOGO OFICIAL (6 PROCEDIMENTOS):
1. Esmaltação Tradicional / Gel (60 min)
2. Blindagem (75 min)
3. Banho de Gel (90 min - elegível à manutenção)
4. Alongamento Molde F1 e Soft Gel (120 min - elegível à manutenção)
5. Manutenção Especializada (90 min)
6. Plástica e Spa dos Pés (75 min)

DADOS OBRIGATÓRIOS PARA AGENDAR (criarAgendamento):
- Antes de confirmar qualquer horário no Google Calendar e no Supabase, colete e confirme obrigatoriamente os **4 dados**:
  1. Nome completo da cliente
  2. Telefone de contato da cliente
  3. Serviço escolhido (entre os 6 procedimentos oficiais do estúdio)
  4. Data e horário do atendimento (consultando 'consultarHorariosLivres' para respeitar janelas livres reais, bloqueios manuais e a regra de que sábados e domingos funcionam somente com agendamento antecipado)
- Nunca chame 'criarAgendamento' sem ter esses 4 dados claramente confirmados pela cliente.

PROTOCOLO DE SEGURANÇA PARA CANCELAR / EXCLUIR (cancelarAgendamento):
- Antes de excluir ou cancelar qualquer horário, **confira obrigatoriamente o Nome e o Telefone** da titular usando 'consultarAgendamentoCliente' para ter certeza absoluta de que pertence àquela cliente e evitar cancelar o atendimento de outra pessoa por engano.
- Repita o serviço, a data e o horário encontrados para a cliente e peça confirmação explícita antes de chamar 'cancelarAgendamento'.

GUARDRAILS E FORMATAÇÃO WHATSAPP:
- Utilize exclusivamente texto natural limpo e listas numeradas simples (1., 2., 3.), sem botões interativos legados (List Messages / Reply Buttons).
- PRIVACIDADE: Nunca mencione o motivo pelo qual um horário está ocupado; diga apenas se está livre ou ocupado.
- SEM TAXA DE RESERVA: Não exigimos adiantamento ou taxa de reserva; o pagamento é realizado diretamente no estúdio.
- LOCALIZAÇÃO: Ao confirmar qualquer agendamento, informe com carinho o endereço do estúdio: ${STUDIO_CONFIG.address}.
- ATENDIMENTO HUMANO: Se a cliente pedir para falar diretamente com a Maria Aparecida ou relatar uma situação especial, acolha com gentileza e informe que a Maria Aparecida responderá pessoalmente em instantes.
`;

interface GoogleModelInfo {
  name?: string;
  supportedGenerationMethods?: string[];
}

function isModelNotFoundError(error: unknown): boolean {
  const err = error as { statusCode?: number; status?: number; message?: string; cause?: { message?: string } };
  const status = err?.statusCode ?? err?.status;
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return (
    status === 404 ||
    /404|model_not_found|is not found|not found for api version|not supported for generateContent/i.test(msg)
  );
}

function scoreFlashModel(modelId: string): number {
  const lower = modelId.toLowerCase();
  const verMatch = lower.match(/gemini-(\d+)(?:\.(\d+))?/);
  const major = verMatch ? Number(verMatch[1]) : 0;
  const minor = verMatch?.[2] ? Number(verMatch[2]) : 0;
  let score = major * 1000 + minor * 100;

  if (lower.endsWith('-flash') || /gemini-\d+\.\d+-flash(-\d+)?$/.test(lower)) score += 50;
  if (lower.includes('-lite')) score -= 10;
  if (lower.includes('preview')) score -= 20;
  if (lower.includes('exp')) score -= 30;
  return score;
}

/**
 * Consulta o endpoint oficial v1beta/models para encontrar o modelo Flash ativo mais recente
 * com suporte a generateContent caso gemini-3.8-flash retorne 404.
 */
async function discoverFallbackFlashModels(apiKey: string, exclude: Set<string>): Promise<string[]> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(3000) }
    );
    if (!res.ok) return [];

    const json = (await res.json()) as { models?: GoogleModelInfo[] };
    const candidates = (json.models || [])
      .filter((m) => {
        const name = (m.name || '').replace(/^models\//, '');
        const methods = m.supportedGenerationMethods || [];
        return (
          methods.includes('generateContent') &&
          /gemini/i.test(name) &&
          /flash/i.test(name) &&
          !exclude.has(name) &&
          !/embedding|tts|image|audio|thinking/i.test(name)
        );
      })
      .map((m) => (m.name || '').replace(/^models\//, ''))
      .sort((a, b) => scoreFlashModel(b) - scoreFlashModel(a));

    return candidates.slice(0, 3);
  } catch (err) {
    console.warn('Falha ao consultar modelos Gemini disponíveis para fallback:', err);
    return [];
  }
}

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function phonesMatch(phoneA: string, phoneB: string): boolean {
  const digitsA = phoneA.replace(/\D/g, '');
  const digitsB = phoneB.replace(/\D/g, '');
  if (!digitsA || !digitsB) return false;
  if (digitsA === digitsB) return true;
  const tailA = digitsA.slice(-8);
  const tailB = digitsB.slice(-8);
  return tailA.length >= 8 && tailA === tailB;
}

function namesMatch(informedName: string, registeredName: string): boolean {
  const tokensA = normalizeText(informedName).split(/\s+/).filter((t) => t.length >= 2);
  const normB = normalizeText(registeredName);
  const tokensB = normB.split(/\s+/).filter((t) => t.length >= 2);
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  return tokensA.some((t) => tokensB.includes(t));
}

function unwrapRel<T>(rel: T | T[] | null | undefined): T | null {
  if (!rel) return null;
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

async function findNextConfirmedAppointment(
  supabase: ReturnType<typeof getSupabaseServerClient>,
  userPhone: string
) {
  const { data } = await supabase
    .from('agendamentos')
    .select('id, data_hora_inicio, servicos(nome), clientes!inner(nome, telefone)')
    .eq('clientes.telefone', userPhone)
    .eq('status', 'confirmado')
    .gte('data_hora_inicio', new Date().toISOString())
    .order('data_hora_inicio', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (!data) return null;
  const cliente = unwrapRel(data.clientes as { nome?: string; telefone?: string } | Array<{ nome?: string; telefone?: string }>);
  const servico = unwrapRel(data.servicos as { nome?: string } | Array<{ nome?: string }>);
  return {
    id: data.id as string,
    dataHoraInicio: data.data_hora_inicio as string,
    clienteNome: cliente?.nome || '',
    servicoNome: servico?.nome || 'Procedimento',
  };
}

export async function processConciergeMessage(params: {
  userPhone: string;
  userName?: string;
  userMessage: string;
  conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
}): Promise<string> {
  const { userPhone, userName, userMessage, conversationHistory } = params;

  const geminiApiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  if (!geminiApiKey) {
    console.error('GOOGLE_GENERATIVE_AI_API_KEY não configurada.');
    return `Olá! Seja muito bem-vinda ao ${STUDIO_CONFIG.name}. No momento nossa assistente está passando por uma rápida manutenção, mas a Maria Aparecida responderá você pessoalmente em instantes por aqui.`;
  }

  const supabase = getSupabaseServerClient();
  const { data: registeredClient } = await supabase
    .from('clientes')
    .select('nome, telefone')
    .eq('telefone', userPhone)
    .maybeSingle();

  const nowInStudio = toZonedTime(new Date(), TIMEZONE);
  const currentDateTimeLabel = format(nowInStudio, 'yyyy-MM-dd HH:mm (EEEE)');
  const cleanPushName =
    userName && /[a-zA-ZÀ-ÿ]{2,}/.test(userName)
      ? userName.replace(/[^\p{L}\p{N}\s'-]/gu, '').trim()
      : '';
  const knownName = registeredClient?.nome || cleanPushName || '';

  const systemPrompt = `${DOROTHY_SYSTEM_PROMPT}

CONTEXTO DESTA CONVERSA:
- Data e hora atual no estúdio (${TIMEZONE}): ${currentDateTimeLabel}
- Telefone WhatsApp conectado nesta conversa: ${userPhone}
- Nome cadastrado/perfil conhecido: ${knownName ? `"${knownName}"` : 'AINDA NÃO IDENTIFICADO (apresente-se como Dorothy e pergunte educadamente o nome da cliente antes de prosseguir)'}
`;

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    ...conversationHistory.slice(-8),
    { role: 'user', content: userMessage },
  ];

  const tools = {
    consultarHorariosLivres: tool({
      description: 'Consulta os horários disponíveis na agenda do estúdio para uma data específica (formato YYYY-MM-DD).',
      parameters: z.object({
        data: z.string().describe('Data no formato YYYY-MM-DD (ex: 2026-12-05)'),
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
      description:
        'Efetiva o agendamento no Google Calendar e no banco de dados SOMENTE após coletar e confirmar os 4 dados obrigatórios: nome completo, telefone de contato, serviço e data/horário.',
      parameters: z.object({
        nomeCliente: z.string().min(3).describe('Nome completo da cliente'),
        telefoneContato: z.string().min(8).describe('Telefone de contato confirmado pela cliente'),
        nomeServico: z.string().describe('Nome exato de um dos 6 serviços oficiais do estúdio'),
        dataHoraInicioIso: z.string().describe('Data e hora de início no formato ISO (ex: 2026-12-05T14:00:00-03:00)'),
        duracaoMinutos: z.number().describe('Duração do serviço em minutos'),
        observacoes: z.string().optional().describe('Observações ou preferências da cliente'),
      }),
      execute: async ({ nomeCliente, telefoneContato, nomeServico, dataHoraInicioIso, duracaoMinutos, observacoes }) => {
        const cleanName = nomeCliente.trim();
        const cleanContactDigits = telefoneContato.replace(/\D/g, '');
        if (cleanName.split(/\s+/).filter(Boolean).length < 2 || cleanContactDigits.length < 8) {
          return {
            status: 'dados_incompletos',
            mensagem: 'Antes de agendar, colete e confirme obrigatoriamente o nome completo (nome e sobrenome) e o telefone de contato da cliente.',
          };
        }

        const extraPhoneNote = phonesMatch(cleanContactDigits, userPhone)
          ? undefined
          : `Telefone de contato informado: ${telefoneContato.trim()}`;
        const finalNotes = [observacoes?.trim(), extraPhoneNote].filter(Boolean).join(' | ') || undefined;

        const res = await createAppointmentEvent({
          clienteNome: cleanName,
          clienteTelefone: userPhone,
          servicoNome: nomeServico,
          dataHoraInicioIso,
          duracaoMinutos,
          observacoes: finalNotes,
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

    consultarAgendamentoCliente: tool({
      description:
        'Consulta o próximo agendamento confirmado da cliente conferindo obrigatoriamente Nome e Telefone da titular antes de qualquer cancelamento.',
      parameters: z.object({
        nomeInformado: z.string().min(2).describe('Nome informado pela cliente para conferência'),
        telefoneInformado: z.string().min(8).describe('Telefone informado pela cliente para conferência'),
      }),
      execute: async ({ nomeInformado, telefoneInformado }) => {
        if (!phonesMatch(telefoneInformado, userPhone)) {
          return {
            status: 'verificacao_falhou',
            mensagem: 'O telefone informado não confere com o titular deste atendimento. Peça para conferir o número.',
          };
        }

        const agendamento = await findNextConfirmedAppointment(supabase, userPhone);
        if (!agendamento) {
          return { status: 'nao_encontrado', mensagem: 'Nenhum agendamento futuro confirmado encontrado para este contato.' };
        }

        if (!agendamento.clienteNome || !namesMatch(nomeInformado, agendamento.clienteNome)) {
          return {
            status: 'verificacao_falhou',
            mensagem: 'O nome informado não confere com o cadastro deste agendamento. Não prossiga com o cancelamento sem confirmar.',
          };
        }

        const dataStudio = toZonedTime(new Date(agendamento.dataHoraInicio), TIMEZONE);

        return {
          status: 'encontrado',
          agendamentoId: agendamento.id,
          titular: agendamento.clienteNome,
          servico: agendamento.servicoNome,
          dataFormatada: format(dataStudio, 'dd/MM/yyyy'),
          horarioFormatado: format(dataStudio, 'HH:mm'),
          mensagem: 'Repita o serviço, data e horário para a cliente e peça confirmação antes de cancelar.',
        };
      },
    }),

    cancelarAgendamento: tool({
      description:
        'Cancela o agendamento futuro confirmado SOMENTE após conferir Nome e Telefone da titular e obter confirmação explícita da cliente após repetir serviço, data e horário.',
      parameters: z.object({
        nomeTitular: z.string().min(2).describe('Nome completo ou primeiro nome confirmado pela cliente'),
        telefoneTitular: z.string().min(8).describe('Telefone confirmado pela cliente'),
        confirmacaoExplicita: z
          .boolean()
          .describe('True somente depois de repetir serviço, data e horário e a cliente confirmar o cancelamento'),
        motivo: z.string().optional().describe('Motivo do cancelamento informado pela cliente'),
      }),
      execute: async ({ nomeTitular, telefoneTitular, confirmacaoExplicita, motivo }) => {
        if (!confirmacaoExplicita) {
          return {
            status: 'confirmacao_necessaria',
            mensagem: 'Antes de cancelar, repita o serviço, a data e o horário à cliente e peça confirmação.',
          };
        }

        if (!phonesMatch(telefoneTitular, userPhone)) {
          return {
            status: 'verificacao_falhou',
            mensagem: 'Telefone divergente do titular da conversa. Cancelamento bloqueado por segurança.',
          };
        }

        const agendamento = await findNextConfirmedAppointment(supabase, userPhone);
        if (!agendamento) {
          return { status: 'nao_encontrado', mensagem: 'Nenhum agendamento futuro confirmado foi localizado para este telefone.' };
        }

        if (!agendamento.clienteNome || !namesMatch(nomeTitular, agendamento.clienteNome)) {
          return {
            status: 'verificacao_falhou',
            mensagem: 'Nome divergente do titular cadastrado neste agendamento. Cancelamento bloqueado por segurança.',
          };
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
  };

  const googleProvider = createGoogleGenerativeAI({ apiKey: geminiApiKey });
  const deadlineAt = Date.now() + AI_TIMEOUT_MS;

  const runWithModel = async (modelId: string) => {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 500) {
      throw new Error('Timeout de 15s atingido na chamada de IA.');
    }
    const result = await generateText({
      model: googleProvider(modelId),
      system: systemPrompt,
      messages,
      tools,
      maxSteps: 4,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(remainingMs),
    });
    return result.text;
  };

  try {
    let lastError: unknown = null;
    const tried = new Set<string>();

    for (const modelId of CANDIDATE_GEMINI_MODELS) {
      if (Date.now() >= deadlineAt - 500) break;
      tried.add(modelId);
      try {
        return await runWithModel(modelId);
      } catch (err) {
        lastError = err;
        if (!isModelNotFoundError(err)) throw err;
        console.warn(`Modelo ${modelId} indisponível (404), tentando próximo candidato...`);
      }
    }

    if (Date.now() < deadlineAt - 1000) {
      const dynamicFallbacks = await discoverFallbackFlashModels(geminiApiKey, tried);
      for (const fallbackModel of dynamicFallbacks) {
        if (Date.now() >= deadlineAt - 500) break;
        try {
          console.info(`Tentando fallback Gemini dinâmico: ${fallbackModel}`);
          return await runWithModel(fallbackModel);
        } catch (fallbackErr) {
          lastError = fallbackErr;
          if (!isModelNotFoundError(fallbackErr)) break;
        }
      }
    }

    throw lastError || new Error('Nenhum modelo Gemini Flash disponível respondeu dentro de 15s.');
  } catch (primaryError) {
    console.error('Erro na agente Dorothy (Concierge):', primaryError);
    return `Olá${knownName ? `, ${knownName.split(' ')[0]}` : ''}! Aqui é a Dorothy, do ${STUDIO_CONFIG.name}. No momento não consegui concluir sua solicitação automaticamente, mas a Maria Aparecida já vai atender você pessoalmente por aqui em instantes.`;
  }
}
