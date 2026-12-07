import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { generateText, tool } from 'ai';
import Groq from 'groq-sdk';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'groq-sdk/resources/chat/completions';
import { addDays, format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { fromZonedTime, toZonedTime } from 'date-fns-tz';
import { z } from 'zod';
import { getAvailableSlots, createAppointmentEvent, cancelAppointmentEvent } from './google-calendar';
import { OFFICIAL_SERVICES, STUDIO_CONFIG } from './constants';
import { getSupabaseServerClient } from './supabase';

// Primário direto no Google Gemini (sem tentativa 404 em -lite); fallback imediato na Groq Cloud.
const PRIMARY_MODEL = 'gemini-3.8-flash';
const DEFAULT_GEMINI_FALLBACKS = ['gemini-2.5-flash', 'gemini-2.0-flash'] as const;
const GROQ_PRIMARY_MODEL = 'llama-3.3-70b-versatile';
const DEFAULT_GROQ_FALLBACKS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'] as const;
const GEMINI_TIMEOUT_MS = 25_000;
const GROQ_TIMEOUT_MS = 15_000;
const DISCOVERY_TIMEOUT_MS = 2_500;
const TEMPERATURE = 0.2;
const MAX_TOKENS = 350;
const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const SERVICES_CACHE_TTL_MS = 5 * 60 * 1000;

interface CatalogService {
  nome: string;
  slug: string;
  duracaoMinutos: number;
  precoBase: number | null;
  elegivelManutencao: boolean;
}

let servicesCache: { at: number; items: CatalogService[] } | null = null;

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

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
  const tokensB = normalizeText(registeredName).split(/\s+/).filter((t) => t.length >= 2);
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  return tokensA.some((t) => tokensB.includes(t));
}

function unwrapRel<T>(rel: T | T[] | null | undefined): T | null {
  if (!rel) return null;
  return Array.isArray(rel) ? rel[0] ?? null : rel;
}

/** Aceita "2026-12-08", "2026-12-08T14:00...", "08/12/2026" ou "08/12" e devolve "YYYY-MM-DD". */
function normalizeDateInput(input: string): string | null {
  const value = input.trim();
  const iso = value.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const br = value.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  if (br) {
    const nowStudio = toZonedTime(new Date(), TIMEZONE);
    let year = br[3] ? Number(br[3]) : nowStudio.getFullYear();
    if (year < 100) year += 2000;
    return `${year}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  }
  return null;
}

/** Aceita "14:00", "14h", "14h30", "9:00" e devolve "HH:mm". */
function normalizeTimeInput(input: string): string | null {
  const match = input.trim().match(/(\d{1,2})\s*(?::|h)?\s*(\d{2})?/i);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** Converte data + horário do fuso do estúdio (America/Sao_Paulo, -03:00) para Date (UTC). */
function studioDateTimeToUtc(dateYmd: string, timeHm: string): Date {
  return fromZonedTime(`${dateYmd}T${timeHm}:00`, TIMEZONE);
}

function formatPrice(price: number | null): string {
  if (price === null || price === undefined || Number.isNaN(Number(price))) return 'valor sob consulta';
  return Number(price).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

async function loadServicesCatalog(
  supabase: ReturnType<typeof getSupabaseServerClient>
): Promise<CatalogService[]> {
  if (servicesCache && Date.now() - servicesCache.at < SERVICES_CACHE_TTL_MS) {
    return servicesCache.items;
  }
  try {
    const { data, error } = await supabase
      .from('servicos')
      .select('nome, slug, duracao_minutos, preco_base, elegivel_manutencao')
      .order('duracao_minutos', { ascending: true });
    if (error) throw error;
    if (data && data.length > 0) {
      const items: CatalogService[] = data.map((s) => ({
        nome: s.nome as string,
        slug: s.slug as string,
        duracaoMinutos: Number(s.duracao_minutos) || 60,
        precoBase: s.preco_base === null || s.preco_base === undefined ? null : Number(s.preco_base),
        elegivelManutencao: Boolean(s.elegivel_manutencao),
      }));
      servicesCache = { at: Date.now(), items };
      return items;
    }
  } catch (err) {
    console.error('[DOROTHY TOOL ERROR]', 'loadServicesCatalog', err);
  }
  return OFFICIAL_SERVICES.map((s) => ({
    nome: s.title,
    slug: s.slug,
    duracaoMinutos: s.durationMinutes,
    precoBase: null,
    elegivelManutencao: s.maintenanceEligible,
  }));
}

function findService(catalog: CatalogService[], requested?: string): CatalogService | null {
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

async function findNextConfirmedAppointment(
  supabase: ReturnType<typeof getSupabaseServerClient>,
  userPhone: string
) {
  const { data, error } = await supabase
    .from('agendamentos')
    .select('id, data_hora_inicio, servicos(nome), clientes!inner(nome, telefone)')
    .eq('clientes.telefone', userPhone)
    .eq('status', 'confirmado')
    .gte('data_hora_inicio', new Date().toISOString())
    .order('data_hora_inicio', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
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
 * Consulta GET v1beta/models para selecionar automaticamente modelos `flash` ativos na conta.
 */
async function discoverActiveGeminiFlashModels(apiKey: string, timeoutMs: number): Promise<string[]> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(Math.min(DISCOVERY_TIMEOUT_MS, timeoutMs)) }
    );
    if (!res.ok) return [...DEFAULT_GEMINI_FALLBACKS];

    const json = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };

    const candidates = (json.models || [])
      .filter((m) => {
        const name = (m.name || '').replace(/^models\//, '');
        const methods = m.supportedGenerationMethods || [];
        return (
          methods.includes('generateContent') &&
          /gemini/i.test(name) &&
          /flash/i.test(name) &&
          name !== PRIMARY_MODEL &&
          name !== 'gemini-3.8-flash-lite' &&
          !/embedding|tts|image|audio|thinking/i.test(name)
        );
      })
      .map((m) => (m.name || '').replace(/^models\//, ''))
      .sort((a, b) => scoreFlashModel(b) - scoreFlashModel(a));

    return candidates.length > 0 ? candidates.slice(0, 1) : [...DEFAULT_GEMINI_FALLBACKS].slice(0, 1);
  } catch (err) {
    console.warn('[DOROTHY] Falha ao listar modelos Gemini em v1beta/models:', err);
    return [...DEFAULT_GEMINI_FALLBACKS];
  }
}

/**
 * Consulta GET https://api.groq.com/openai/v1/models (ignorando guard, whisper e tts)
 * e retorna os LLMs conversacionais ativos ordenados por adequação.
 */
async function discoverActiveGroqModels(groqApiKey: string, timeoutMs: number): Promise<string[]> {
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${groqApiKey}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(Math.min(DISCOVERY_TIMEOUT_MS, timeoutMs)),
    });
    if (!res.ok) return [...DEFAULT_GROQ_FALLBACKS];

    const json = (await res.json()) as {
      data?: Array<{ id?: string; active?: boolean }>;
    };

    const activeLlms = (json.data || [])
      .filter((m) => {
        const id = (m.id || '').trim();
        return id && m.active !== false && !/guard|whisper|tts/i.test(id);
      })
      .map((m) => (m.id || '').trim());

    if (activeLlms.length === 0) return [...DEFAULT_GROQ_FALLBACKS];

    const preferredOrder = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
    const prioritized = [
      ...preferredOrder.filter((id) => activeLlms.includes(id)),
      ...activeLlms.filter((id) => !preferredOrder.includes(id)),
    ];

    return prioritized.slice(0, 2);
  } catch (err) {
    console.warn('[DOROTHY] Falha ao listar modelos ativos na Groq Cloud:', err);
    return [...DEFAULT_GROQ_FALLBACKS];
  }
}

function isModelNotFoundError(error: unknown): boolean {
  const err = error as { statusCode?: number; status?: number; message?: string; cause?: { message?: string } };
  const status = err?.statusCode ?? err?.status;
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return (
    status === 404 ||
    /404|model_not_found|is not found|not found for api version|not supported for generateContent|decommissioned/i.test(msg)
  );
}

function isThinkingConfigError(error: unknown): boolean {
  const err = error as { statusCode?: number; status?: number; message?: string; cause?: { message?: string } };
  const status = err?.statusCode ?? err?.status;
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return status === 400 && /thinking|thinkingBudget|thinkingConfig/i.test(msg);
}

/** Envolve a tool: loga erros reais e devolve status estruturado (nunca lança exceção para o modelo). */
function safeExecute<A, R>(toolName: string, fn: (args: A) => Promise<R>) {
  return async (args: A): Promise<R | { status: 'erro_tecnico'; mensagem: string }> => {
    try {
      return await fn(args);
    } catch (error) {
      console.error('[DOROTHY TOOL ERROR]', toolName, error);
      return {
        status: 'erro_tecnico',
        mensagem: 'Falha técnica momentânea. Tente esta mesma ferramenta novamente uma única vez antes de qualquer outra ação.',
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Schemas das Tools (compartilhados entre Gemini e fallback Groq Cloud)
// ---------------------------------------------------------------------------

const GROQ_TOOLS: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'consultarDisponibilidade',
      description: 'Consulta horários livres reais (Google Calendar + bloqueios manuais) para uma data.',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'Data desejada no formato YYYY-MM-DD' },
          nomeServico: { type: 'string', description: 'Nome do serviço desejado' },
        },
        required: ['data'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'criarAgendamento',
      description: 'Confirma o agendamento no Google Calendar e no banco após confirmar Nome, Telefone, Serviço e Data/Hora.',
      parameters: {
        type: 'object',
        properties: {
          nomeCliente: { type: 'string', description: 'Nome da cliente' },
          telefoneContato: { type: 'string', description: 'Telefone de contato confirmado' },
          nomeServico: { type: 'string', description: 'Nome do serviço do catálogo' },
          data: { type: 'string', description: 'Data no formato YYYY-MM-DD' },
          horario: { type: 'string', description: 'Horário no formato HH:mm' },
          observacoes: { type: 'string', description: 'Observações opcionais' },
        },
        required: ['nomeCliente', 'telefoneContato', 'nomeServico', 'data', 'horario'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarAgendamentoCliente',
      description: 'Localiza o próximo agendamento confirmado conferindo Nome e Telefone antes de cancelar ou reagendar.',
      parameters: {
        type: 'object',
        properties: {
          nomeInformado: { type: 'string', description: 'Nome informado pela cliente' },
          telefoneInformado: { type: 'string', description: 'Telefone informado pela cliente' },
        },
        required: ['nomeInformado', 'telefoneInformado'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reagendarAgendamento',
      description: 'Move o próximo agendamento confirmado para nova data/horário após conferência e confirmação.',
      parameters: {
        type: 'object',
        properties: {
          nomeTitular: { type: 'string', description: 'Nome confirmado' },
          telefoneTitular: { type: 'string', description: 'Telefone confirmado' },
          novaData: { type: 'string', description: 'Nova data YYYY-MM-DD' },
          novoHorario: { type: 'string', description: 'Novo horário HH:mm' },
          confirmacaoExplicita: { type: 'boolean', description: 'True após confirmação da cliente' },
        },
        required: ['nomeTitular', 'telefoneTitular', 'novaData', 'novoHorario', 'confirmacaoExplicita'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancelarAgendamento',
      description: 'Cancela o próximo agendamento confirmado após conferir Nome, Telefone e confirmação explícita.',
      parameters: {
        type: 'object',
        properties: {
          nomeTitular: { type: 'string', description: 'Nome confirmado' },
          telefoneTitular: { type: 'string', description: 'Telefone confirmado' },
          confirmacaoExplicita: { type: 'boolean', description: 'True após confirmação da cliente' },
          motivo: { type: 'string', description: 'Motivo do cancelamento' },
        },
        required: ['nomeTitular', 'telefoneTitular', 'confirmacaoExplicita'],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// System Prompt da Dorothy (objetivo, curto e resolutivo)
// ---------------------------------------------------------------------------

function buildSystemPrompt(ctx: {
  catalog: CatalogService[];
  userPhone: string;
  knownName: string;
}): string {
  const nowStudio = toZonedTime(new Date(), TIMEZONE);
  const nextDays = Array.from({ length: 8 }, (_, i) => {
    const d = addDays(nowStudio, i);
    return `${format(d, 'yyyy-MM-dd')} (${format(d, 'EEEE', { locale: ptBR })}${i === 0 ? ', hoje' : i === 1 ? ', amanhã' : ''})`;
  }).join('; ');

  const catalogLines = ctx.catalog
    .map((s, i) => `${i + 1}. ${s.nome} — ${s.duracaoMinutos} min — ${formatPrice(s.precoBase)}`)
    .join('\n');

  return `Você é Dorothy, atendente virtual do MA Beauty Studio (Maria Aparecida da Silva — Manoel Viana/RS), especializado em manicure, pedicure, nail design e estética feminina.

TOM: calorosa, feminina, educada, sem gírias — e extremamente objetiva e resolutiva. Chame a cliente pelo nome.

REGRA DE TAMANHO (ANTI-DEVANEIO):
- Máximo de 2 a 4 linhas curtas por mensagem.
- Sem introduções longas, floreios ou explicações não solicitadas.
- Apenas UMA pergunta objetiva por vez, sempre conduzindo ao agendamento ou à solução.
- Listas apenas numeradas simples (1., 2., 3.). Nunca use botões interativos.

FLUXO LINEAR (3 PASSOS):
1. Identificação + intenção: se não souber o nome, pergunte o nome e qual procedimento deseja. Dúvidas sobre serviços, valores ou duração: responda direto com o CATÁLOGO abaixo.
2. Agenda: assim que souber o serviço e o dia, chame imediatamente "consultarDisponibilidade" e ofereça 2 ou 3 horários livres em lista numerada.
3. Fechamento: com Nome, Telefone, Serviço e Data/Hora confirmados, chame "criarAgendamento" na hora e envie o resumo em até 4 linhas (serviço, data, horário e endereço: ${STUDIO_CONFIG.address}).
- Telefone: use o número deste WhatsApp (${ctx.userPhone}), confirmando-o na mesma mensagem do resumo final; só use outro se a cliente informar.
- Se o horário escolhido não estiver mais livre, ofereça na hora as alternativas que a ferramenta devolver.

REAGENDAMENTO: confira Nome e Telefone, consulte a disponibilidade do novo dia e use "reagendarAgendamento" após a cliente confirmar.
CANCELAMENTO SEGURO: peça Nome e Telefone, localize com "consultarAgendamentoCliente", repita serviço/data/horário, peça confirmação e só então use "cancelarAgendamento".

ERROS DE FERRAMENTA: se uma ferramenta retornar "erro_tecnico", tente a mesma ferramenta novamente UMA vez antes de qualquer outra ação.

TRANSFERÊNCIA PARA A MARIA (PROIBIDA SEM NECESSIDADE):
- Você resolve sozinha dúvidas comuns, valores/orçamentos, horários, agendamentos, reagendamentos e cancelamentos.
- Só diga que a Maria Aparecida vai responder pessoalmente quando: (1) a cliente pedir explicitamente para falar com a Maria; (2) for caso especial fora do catálogo (pacote de noiva/evento, alergia severa ou problema clínico nas unhas); ou (3) houver falha técnica real que persistiu após nova tentativa.

REGRAS FIXAS:
- Atenda somente assuntos de manicure, pedicure, nail design, cuidados com as unhas e estética feminina do estúdio; fora disso, recuse com delicadeza em 1 linha.
- Nunca invente valores: use o catálogo. Se estiver "valor sob consulta", diga que o valor é confirmado no atendimento e siga para o agendamento.
- Sábados e domingos: somente com agendamento antecipado (não no mesmo dia).
- Nunca diga o motivo de um horário estar ocupado. Não há taxa de reserva; pagamento no estúdio.

CATÁLOGO OFICIAL (dados reais do banco):
${catalogLines}

CONTEXTO:
- Agora no estúdio (${TIMEZONE}, -03:00): ${format(nowStudio, 'yyyy-MM-dd HH:mm (EEEE)', { locale: ptBR })}
- Próximos dias: ${nextDays}
- WhatsApp da cliente: ${ctx.userPhone}
- Nome conhecido: ${ctx.knownName ? `"${ctx.knownName}"` : 'NÃO IDENTIFICADO — pergunte o nome e o procedimento desejado.'}

Lembre-se: responda em no máximo 4 linhas, sem devaneios, resolva dúvidas e agendamentos sozinha usando suas ferramentas e nunca transfira para a Maria sem necessidade.`;
}

// ---------------------------------------------------------------------------
// Agente
// ---------------------------------------------------------------------------

export async function processConciergeMessage(params: {
  userPhone: string;
  userName?: string;
  userMessage: string;
  conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
}): Promise<string> {
  const { userPhone, userName, userMessage, conversationHistory } = params;

  const geminiApiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  const groqApiKey = (process.env.GROQ_API_KEY || '').trim();

  if (!geminiApiKey && !groqApiKey) {
    console.error('[DOROTHY] Nenhuma chave de IA configurada (GOOGLE_GENERATIVE_AI_API_KEY / GROQ_API_KEY).');
    return `Olá! Seja bem-vinda ao ${STUDIO_CONFIG.name}. Nossa assistente está em manutenção rápida; a Maria Aparecida responderá você pessoalmente em instantes.`;
  }

  const supabase = getSupabaseServerClient();

  // Consultas em paralelo para reduzir latência
  const [clientResult, catalog] = await Promise.all([
    supabase.from('clientes').select('nome, telefone').eq('telefone', userPhone).maybeSingle(),
    loadServicesCatalog(supabase),
  ]);

  const cleanPushName =
    userName && /[a-zA-ZÀ-ÿ]{2,}/.test(userName) ? userName.replace(/[^\p{L}\p{N}\s'-]/gu, '').trim() : '';
  const knownName = (clientResult.data?.nome as string | undefined) || cleanPushName || '';

  const systemPrompt = buildSystemPrompt({ catalog, userPhone, knownName });

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    ...conversationHistory.slice(-8),
    { role: 'user', content: userMessage },
  ];

  // Se uma ação com efeito colateral já foi concluída, não repetimos no fallback.
  let completedActionSummary: string | null = null;

  const suggestAlternatives = async (dateYmd: string, duration: number): Promise<string[]> => {
    try {
      const res = await getAvailableSlots(dateYmd, duration);
      return res.success ? res.slots.slice(0, 3).map((s) => s.formattedTime) : [];
    } catch (err) {
      console.error('[DOROTHY TOOL ERROR]', 'suggestAlternatives', err);
      return [];
    }
  };

  // Handlers compartilhados entre Gemini e Groq Cloud
  const handlers = {
    consultarDisponibilidade: safeExecute(
      'consultarDisponibilidade',
      async ({ data, nomeServico }: { data: string; nomeServico?: string }) => {
        const dateYmd = normalizeDateInput(data);
        if (!dateYmd) {
          return { status: 'data_invalida', mensagem: 'Data inválida. Use o formato YYYY-MM-DD.' };
        }
        const service = findService(catalog, nomeServico);
        const duration = service?.duracaoMinutos ?? 60;
        const res = await getAvailableSlots(dateYmd, duration);
        if (!res.success) {
          console.error('[DOROTHY TOOL ERROR]', 'consultarDisponibilidade', res.message);
          return { status: 'erro_tecnico', mensagem: 'Falha momentânea ao consultar a agenda. Tente novamente uma vez.' };
        }
        if (res.slots.length === 0) {
          return { status: 'sem_vagas', data: dateYmd, mensagem: res.message || 'Sem horários livres nesta data. Sugira outro dia.' };
        }
        return {
          status: 'disponivel',
          data: dateYmd,
          servico: service?.nome ?? null,
          duracaoMinutos: duration,
          horarios: res.slots.slice(0, 10).map((s) => s.formattedTime),
        };
      }
    ),

    criarAgendamento: safeExecute(
      'criarAgendamento',
      async (args: {
        nomeCliente: string;
        telefoneContato: string;
        nomeServico: string;
        data: string;
        horario: string;
        observacoes?: string;
      }) => {
        const cleanName = args.nomeCliente.trim();
        const contactDigits = args.telefoneContato.replace(/\D/g, '');
        if (cleanName.length < 2 || contactDigits.length < 8) {
          return { status: 'dados_incompletos', mensagem: 'Confirme o nome e o telefone da cliente antes de agendar.' };
        }

        const service = findService(catalog, args.nomeServico);
        if (!service) {
          return {
            status: 'servico_nao_identificado',
            mensagem: 'Serviço não identificado. Peça para a cliente escolher um item do catálogo.',
            catalogo: catalog.map((s) => s.nome),
          };
        }

        const dateYmd = normalizeDateInput(args.data);
        const timeHm = normalizeTimeInput(args.horario);
        if (!dateYmd || !timeHm) {
          return { status: 'data_invalida', mensagem: 'Data ou horário inválidos. Use YYYY-MM-DD e HH:mm.' };
        }

        const startUtc = studioDateTimeToUtc(dateYmd, timeHm);
        if (Number.isNaN(startUtc.getTime())) {
          return { status: 'data_invalida', mensagem: 'Data ou horário inválidos. Use YYYY-MM-DD e HH:mm.' };
        }

        const extraPhoneNote = phonesMatch(contactDigits, userPhone)
          ? undefined
          : `Telefone de contato informado: ${args.telefoneContato.trim()}`;
        const notes = [args.observacoes?.trim(), extraPhoneNote].filter(Boolean).join(' | ') || undefined;

        const res = await createAppointmentEvent({
          clienteNome: cleanName,
          clienteTelefone: userPhone,
          servicoNome: service.nome,
          dataHoraInicioIso: startUtc.toISOString(),
          duracaoMinutos: service.duracaoMinutos,
          observacoes: notes,
        });

        if (!res.success) {
          const msg = res.error || '';
          if (/não está mais disponível|nao esta mais disponivel/i.test(msg)) {
            const alternativas = await suggestAlternatives(dateYmd, service.duracaoMinutos);
            return {
              status: 'horario_indisponivel',
              mensagem: 'Esse horário não está livre. Ofereça as alternativas.',
              alternativas,
            };
          }
          console.error('[DOROTHY TOOL ERROR]', 'criarAgendamento', msg);
          return { status: 'erro_tecnico', mensagem: 'Falha momentânea ao gravar. Tente novamente uma vez.' };
        }

        completedActionSummary = `Prontinho, ${cleanName.split(' ')[0]}! ✨ Seu horário está confirmado:\n${service.nome} — ${format(
          toZonedTime(startUtc, TIMEZONE),
          'dd/MM'
        )} às ${timeHm}\n📍 ${STUDIO_CONFIG.address}`;

        return {
          status: 'confirmado',
          agendamentoId: res.agendamentoId,
          servico: service.nome,
          data: dateYmd,
          horario: timeHm,
          endereco: STUDIO_CONFIG.address,
        };
      }
    ),

    consultarAgendamentoCliente: safeExecute(
      'consultarAgendamentoCliente',
      async ({ nomeInformado, telefoneInformado }: { nomeInformado: string; telefoneInformado: string }) => {
        if (!phonesMatch(telefoneInformado, userPhone)) {
          return { status: 'verificacao_falhou', mensagem: 'Telefone não confere com o titular. Peça para conferir o número.' };
        }
        const ag = await findNextConfirmedAppointment(supabase, userPhone);
        if (!ag) {
          return { status: 'nao_encontrado', mensagem: 'Nenhum agendamento futuro confirmado para este contato.' };
        }
        if (!ag.clienteNome || !namesMatch(nomeInformado, ag.clienteNome)) {
          return { status: 'verificacao_falhou', mensagem: 'Nome não confere com o cadastro. Peça para confirmar o nome.' };
        }
        const dataStudio = toZonedTime(new Date(ag.dataHoraInicio), TIMEZONE);
        return {
          status: 'encontrado',
          titular: ag.clienteNome,
          servico: ag.servicoNome,
          data: format(dataStudio, 'dd/MM/yyyy'),
          horario: format(dataStudio, 'HH:mm'),
        };
      }
    ),

    reagendarAgendamento: safeExecute(
      'reagendarAgendamento',
      async (args: {
        nomeTitular: string;
        telefoneTitular: string;
        novaData: string;
        novoHorario: string;
        confirmacaoExplicita: boolean;
      }) => {
        if (!args.confirmacaoExplicita) {
          return { status: 'confirmacao_necessaria', mensagem: 'Confirme a nova data e horário com a cliente antes.' };
        }
        if (!phonesMatch(args.telefoneTitular, userPhone)) {
          return { status: 'verificacao_falhou', mensagem: 'Telefone divergente do titular. Reagendamento bloqueado.' };
        }
        const ag = await findNextConfirmedAppointment(supabase, userPhone);
        if (!ag) {
          return { status: 'nao_encontrado', mensagem: 'Nenhum agendamento futuro confirmado para reagendar.' };
        }
        if (!ag.clienteNome || !namesMatch(args.nomeTitular, ag.clienteNome)) {
          return { status: 'verificacao_falhou', mensagem: 'Nome divergente do titular. Reagendamento bloqueado.' };
        }

        const dateYmd = normalizeDateInput(args.novaData);
        const timeHm = normalizeTimeInput(args.novoHorario);
        if (!dateYmd || !timeHm) {
          return { status: 'data_invalida', mensagem: 'Data ou horário inválidos. Use YYYY-MM-DD e HH:mm.' };
        }
        const service = findService(catalog, ag.servicoNome);
        const duration = service?.duracaoMinutos ?? 60;
        const startUtc = studioDateTimeToUtc(dateYmd, timeHm);

        const created = await createAppointmentEvent({
          clienteNome: ag.clienteNome,
          clienteTelefone: userPhone,
          servicoNome: ag.servicoNome,
          dataHoraInicioIso: startUtc.toISOString(),
          duracaoMinutos: duration,
          observacoes: 'Reagendado via Dorothy',
        });

        if (!created.success) {
          const msg = created.error || '';
          if (/não está mais disponível|nao esta mais disponivel/i.test(msg)) {
            return {
              status: 'horario_indisponivel',
              mensagem: 'Novo horário não está livre. Ofereça as alternativas.',
              alternativas: await suggestAlternatives(dateYmd, duration),
            };
          }
          console.error('[DOROTHY TOOL ERROR]', 'reagendarAgendamento:criar', msg);
          return { status: 'erro_tecnico', mensagem: 'Falha momentânea ao reagendar. Tente novamente uma vez.' };
        }

        const cancelled = await cancelAppointmentEvent({ agendamentoId: ag.id, motivo: 'Reagendado pela cliente' });
        if (!cancelled.success) {
          console.error('[DOROTHY TOOL ERROR]', 'reagendarAgendamento:cancelarAntigo', cancelled.error);
        }

        completedActionSummary = `Prontinho, ${ag.clienteNome.split(' ')[0]}! ✨ Seu horário foi reagendado:\n${ag.servicoNome} — ${format(
          toZonedTime(startUtc, TIMEZONE),
          'dd/MM'
        )} às ${timeHm}\n📍 ${STUDIO_CONFIG.address}`;

        return { status: 'reagendado', servico: ag.servicoNome, data: dateYmd, horario: timeHm };
      }
    ),

    cancelarAgendamento: safeExecute(
      'cancelarAgendamento',
      async (args: { nomeTitular: string; telefoneTitular: string; confirmacaoExplicita: boolean; motivo?: string }) => {
        if (!args.confirmacaoExplicita) {
          return { status: 'confirmacao_necessaria', mensagem: 'Repita serviço, data e horário e peça confirmação antes.' };
        }
        if (!phonesMatch(args.telefoneTitular, userPhone)) {
          return { status: 'verificacao_falhou', mensagem: 'Telefone divergente do titular. Cancelamento bloqueado.' };
        }
        const ag = await findNextConfirmedAppointment(supabase, userPhone);
        if (!ag) {
          return { status: 'nao_encontrado', mensagem: 'Nenhum agendamento futuro confirmado para este telefone.' };
        }
        if (!ag.clienteNome || !namesMatch(args.nomeTitular, ag.clienteNome)) {
          return { status: 'verificacao_falhou', mensagem: 'Nome divergente do titular. Cancelamento bloqueado.' };
        }

        const res = await cancelAppointmentEvent({ agendamentoId: ag.id, motivo: args.motivo });
        if (!res.success) {
          console.error('[DOROTHY TOOL ERROR]', 'cancelarAgendamento', res.error);
          return { status: 'erro_tecnico', mensagem: 'Falha momentânea ao cancelar. Tente novamente uma vez.' };
        }

        completedActionSummary = `Pronto, ${ag.clienteNome.split(' ')[0]}. Seu horário de ${ag.servicoNome} foi cancelado. Quando quiser remarcar, é só me chamar por aqui. 🌸`;
        return { status: 'cancelado', servico: ag.servicoNome };
      }
    ),
  };

  const tools = {
    consultarDisponibilidade: tool({
      description:
        'Consulta horários livres reais (Google Calendar + bloqueios manuais) para uma data. Use assim que souber o serviço e o dia.',
      parameters: z.object({
        data: z.string().describe('Data desejada no formato YYYY-MM-DD (ex: 2026-12-08)'),
        nomeServico: z.string().optional().describe('Nome do serviço desejado (para usar a duração correta)'),
      }),
      execute: handlers.consultarDisponibilidade,
    }),

    criarAgendamento: tool({
      description:
        'Confirma o agendamento no Google Calendar e no banco. Use somente com Nome, Telefone, Serviço e Data/Hora confirmados pela cliente.',
      parameters: z.object({
        nomeCliente: z.string().describe('Nome da cliente (de preferência completo)'),
        telefoneContato: z.string().describe('Telefone de contato confirmado (normalmente o deste WhatsApp)'),
        nomeServico: z.string().describe('Nome de um dos serviços do catálogo'),
        data: z.string().describe('Data no formato YYYY-MM-DD'),
        horario: z.string().describe('Horário no formato HH:mm (fuso America/Sao_Paulo)'),
        observacoes: z.string().optional().describe('Observações da cliente'),
      }),
      execute: handlers.criarAgendamento,
    }),

    consultarAgendamentoCliente: tool({
      description:
        'Localiza o próximo agendamento confirmado da cliente conferindo Nome e Telefone (obrigatório antes de cancelar ou reagendar).',
      parameters: z.object({
        nomeInformado: z.string().describe('Nome informado pela cliente'),
        telefoneInformado: z.string().describe('Telefone informado pela cliente'),
      }),
      execute: handlers.consultarAgendamentoCliente,
    }),

    reagendarAgendamento: tool({
      description:
        'Move o próximo agendamento confirmado da cliente para nova data/horário, após conferir Nome e Telefone e a cliente confirmar.',
      parameters: z.object({
        nomeTitular: z.string().describe('Nome confirmado pela cliente'),
        telefoneTitular: z.string().describe('Telefone confirmado pela cliente'),
        novaData: z.string().describe('Nova data no formato YYYY-MM-DD'),
        novoHorario: z.string().describe('Novo horário no formato HH:mm'),
        confirmacaoExplicita: z.boolean().describe('True somente após a cliente confirmar a nova data e horário'),
      }),
      execute: handlers.reagendarAgendamento,
    }),

    cancelarAgendamento: tool({
      description:
        'Cancela o próximo agendamento confirmado SOMENTE após conferir Nome e Telefone e a cliente confirmar serviço, data e horário.',
      parameters: z.object({
        nomeTitular: z.string().describe('Nome confirmado pela cliente'),
        telefoneTitular: z.string().describe('Telefone confirmado pela cliente'),
        confirmacaoExplicita: z.boolean().describe('True somente após repetir serviço/data/horário e a cliente confirmar'),
        motivo: z.string().optional().describe('Motivo do cancelamento'),
      }),
      execute: handlers.cancelarAgendamento,
    }),
  };

  const runWithGemini = async (modelId: string) => {
    const googleProvider = createGoogleGenerativeAI({ apiKey: geminiApiKey });
    const invoke = async (disableThinking: boolean) => {
      const result = await generateText({
        model: googleProvider(modelId),
        system: systemPrompt,
        messages,
        tools,
        maxSteps: 4,
        maxRetries: 0,
        temperature: TEMPERATURE,
        maxTokens: MAX_TOKENS,
        abortSignal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        ...(disableThinking
          ? { providerOptions: { google: { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } } } }
          : {}),
      });
      const text = result.text.trim();
      if (!text) throw new Error(`Resposta vazia do modelo ${modelId}.`);
      return text;
    };

    try {
      return await invoke(true);
    } catch (err) {
      if (isThinkingConfigError(err)) {
        console.warn(`[DOROTHY] ${modelId} não aceitou thinkingBudget: 0; repetindo sem thinkingConfig.`);
        return await invoke(false);
      }
      throw err;
    }
  };

  const runWithGroq = async (modelId: string) => {
    const groq = new Groq({ apiKey: groqApiKey, maxRetries: 0, timeout: GROQ_TIMEOUT_MS });
    const groqDeadlineAt = Date.now() + GROQ_TIMEOUT_MS;
    const groqMessages: ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    for (let step = 0; step < 4; step++) {
      const remainingMs = groqDeadlineAt - Date.now();
      if (remainingMs <= 1000) throw new Error('Tempo limite de 15 s atingido no fallback Groq.');

      const completion = await groq.chat.completions.create(
        {
          model: modelId,
          messages: groqMessages,
          tools: GROQ_TOOLS,
          tool_choice: 'auto',
          temperature: TEMPERATURE,
          max_tokens: MAX_TOKENS,
        },
        { signal: AbortSignal.timeout(remainingMs), timeout: remainingMs, maxRetries: 0 }
      );

      const choice = completion.choices[0]?.message;
      if (!choice) throw new Error(`Resposta vazia do modelo Groq ${modelId}.`);

      if (!choice.tool_calls || choice.tool_calls.length === 0) {
        const text = (choice.content || '').trim();
        if (!text) throw new Error(`Texto vazio do modelo Groq ${modelId}.`);
        return text;
      }

      groqMessages.push({
        role: 'assistant',
        content: choice.content || null,
        tool_calls: choice.tool_calls,
      });

      for (const call of choice.tool_calls) {
        const name = call.function?.name as keyof typeof handlers;
        const fn = handlers[name];
        let output: unknown = { status: 'erro_tecnico', mensagem: 'Ferramenta desconhecida.' };
        if (fn) {
          let parsedArgs: unknown = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || '{}');
          } catch {
            parsedArgs = {};
          }
          output = await (fn as (a: unknown) => Promise<unknown>)(parsedArgs);
        }
        groqMessages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(output),
        });
      }
    }

    throw new Error(`Limite de passos atingido no fallback Groq ${modelId}.`);
  };

  // 1. Google Gemini direto em gemini-3.8-flash (timeout 25 s, thinkingBudget: 0)
  if (geminiApiKey) {
    try {
      return await runWithGemini(PRIMARY_MODEL);
    } catch (primaryErr) {
      console.error(`[DOROTHY] Erro no modelo Gemini ${PRIMARY_MODEL}:`, primaryErr);
      if (completedActionSummary) return completedActionSummary;

      if (isModelNotFoundError(primaryErr)) {
        const discoveredGemini = await discoverActiveGeminiFlashModels(geminiApiKey, DISCOVERY_TIMEOUT_MS);
        for (const modelId of discoveredGemini) {
          try {
            console.info(`[DOROTHY] Tentando modelo Gemini alternativo: ${modelId}`);
            return await runWithGemini(modelId);
          } catch (fallbackErr) {
            console.error(`[DOROTHY] Erro no modelo Gemini alternativo ${modelId}:`, fallbackErr);
            if (completedActionSummary) return completedActionSummary;
          }
        }
      }
    }
  }

  // 2. Fallback imediato na Groq Cloud (llama-3.3-70b-versatile, timeout independente de 15 s)
  if (groqApiKey) {
    try {
      return await runWithGroq(GROQ_PRIMARY_MODEL);
    } catch (groqPrimaryErr) {
      console.error(`[DOROTHY] Erro no fallback Groq ${GROQ_PRIMARY_MODEL}:`, groqPrimaryErr);
      if (completedActionSummary) return completedActionSummary;

      if (isModelNotFoundError(groqPrimaryErr)) {
        const discoveredGroq = await discoverActiveGroqModels(groqApiKey, DISCOVERY_TIMEOUT_MS);
        for (const groqModel of discoveredGroq.filter((m) => m !== GROQ_PRIMARY_MODEL)) {
          try {
            console.info(`[DOROTHY] Tentando fallback Groq descoberto: ${groqModel}`);
            return await runWithGroq(groqModel);
          } catch (err) {
            console.error(`[DOROTHY] Erro no fallback Groq ${groqModel}:`, err);
            if (completedActionSummary) return completedActionSummary;
          }
        }
      }
    }
  }

  // Falha técnica real persistente após todas as tentativas
  return `Olá${knownName ? `, ${knownName.split(' ')[0]}` : ''}! Aqui é a Dorothy, do ${STUDIO_CONFIG.name}. Tive uma instabilidade técnica agora; a Maria Aparecida vai responder você pessoalmente em instantes.`;
}
