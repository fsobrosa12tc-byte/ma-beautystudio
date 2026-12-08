import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { generateText, tool } from 'ai';
import { fromZonedTime } from 'date-fns-tz';
import { z } from 'zod';
import {
  cancelAppointmentEvent,
  createAppointmentEvent,
  findNextOpenDaysList,
  getAvailableSlots,
  rescheduleAppointmentEvent,
  updateAppointmentEvent,
} from './google-calendar';
import { OFFICIAL_SERVICES, STUDIO_CONFIG } from './constants';
import { buildTemporalAnchor, getStudioDateParts, type TemporalAnchor } from './date-anchor';
import {
  executeDorothyActionIfPresent,
  findCatalogService,
  loadLiveAgendaSnapshot,
  namesMatch,
  normalizeDateInput,
  normalizeTimeInput,
  phonesMatch,
  searchFutureAppointments,
  type CatalogServiceItem,
  type LiveAgendaSnapshot,
} from './dorothy-actions';
import { getSupabaseServerClient } from './supabase';

// Primário direto no Google Gemini; fallback em Google AI e Groq Cloud.
const PRIMARY_MODEL = 'gemini-3.8-flash';
const DEFAULT_GEMINI_FALLBACKS = ['gemini-2.5-flash', 'gemini-2.0-flash'] as const;
const GEMINI_MAX_STEPS = 3; // Limite estrito para evitar estouro de RPM (429) no plano gratuito
const GEMINI_OVERLOAD_RETRY_DELAYS_MS = [1500, 3000] as const;

const GROQ_EXCLUDED_REGEX = /allam-|orpheus|whisper|prompt-guard|safeguard/i;
const GROQ_DEFAULT_FALLBACK_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
] as const;
const GROQ_MODELS_CACHE_TTL_MS = 10 * 60 * 1000; // Cache de 10 minutos em memória
const GEMINI_MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const GEMINI_RATE_LIMIT_COOLDOWN_MS = 25 * 1000;

const GEMINI_TIMEOUT_MS = 15_000;
const GROQ_CALL_TIMEOUT_MS = 12_000;
const DISCOVERY_TIMEOUT_MS = 4_000;
const MAX_HISTORY_MESSAGES = 6;
const TEMPERATURE = 0.2;
const GROQ_FALLBACK_TEMPERATURE = 0.3;
const GROQ_FALLBACK_MAX_TOKENS = 400;
const MAX_TOKENS = 550;
const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const SERVICES_CACHE_TTL_MS = 5 * 60 * 1000;

type CatalogService = CatalogServiceItem;

type GroqChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null };

interface GroqChatCompletionResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
    };
    finish_reason?: string;
  }>;
}

interface DorothyModelCaches {
  services?: { at: number; items: CatalogService[] } | null;
  groqModels?: { at: number; models: string[] } | null;
  geminiModels?: { at: number; models: string[] } | null;
  primaryGeminiNotFoundUntil?: number;
  geminiRateLimitedUntil?: number;
}

const globalForDorothy = globalThis as unknown as {
  __dorothyModelCaches?: DorothyModelCaches;
};

const modelCaches: DorothyModelCaches =
  globalForDorothy.__dorothyModelCaches ?? (globalForDorothy.__dorothyModelCaches = {});

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

function cleanAssistantReply(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<function=[^>]*>[\s\S]*?<\/function>/gi, '')
    .trim();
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
  if (modelCaches.services && Date.now() - modelCaches.services.at < SERVICES_CACHE_TTL_MS) {
    return modelCaches.services.items;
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
      modelCaches.services = { at: Date.now(), items };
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

async function discoverActiveGeminiFlashModels(apiKey: string): Promise<string[]> {
  if (modelCaches.geminiModels && Date.now() - modelCaches.geminiModels.at < GEMINI_MODELS_CACHE_TTL_MS) {
    return modelCaches.geminiModels.models;
  }
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) }
    );
    if (!res.ok) return [...DEFAULT_GEMINI_FALLBACKS].slice(0, 1);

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

    const selected = candidates.length > 0 ? candidates.slice(0, 1) : [...DEFAULT_GEMINI_FALLBACKS].slice(0, 1);
    modelCaches.geminiModels = { at: Date.now(), models: selected };
    return selected;
  } catch (err) {
    console.warn('[DOROTHY] Falha ao listar modelos Gemini em v1beta/models:', err);
    return [...DEFAULT_GEMINI_FALLBACKS].slice(0, 1);
  }
}

function rankGroqConversationalModel(id: string): number {
  const lower = id.toLowerCase();
  if (lower === 'openai/gpt-oss-120b') return 0;
  if (lower === 'openai/gpt-oss-20b') return 1;
  if (lower === 'qwen/qwen3.8-27b') return 2;
  if (lower.includes('gpt-oss-120b')) return 3;
  if (lower.includes('gpt-oss-20b')) return 4;
  if (lower.includes('qwen3.8')) return 5;
  if (lower.includes('qwen')) return 6;
  if (lower === 'llama-3.3-70b-versatile') return 7;
  if (lower === 'llama-3.1-8b-instant') return 8;
  if (lower.includes('llama')) return 9;
  return 10;
}

/**
 * Consulta GET https://api.groq.com/openai/v1/models com cache em memória de 10 minutos,
 * excluindo apenas allam-*, orpheus, whisper, prompt-guard e safeguard,
 * e priorizando openai/gpt-oss-120b, openai/gpt-oss-20b e qwen/qwen3.8-27b.
 */
async function discoverActiveGroqModels(groqApiKey: string): Promise<string[]> {
  if (
    modelCaches.groqModels &&
    Date.now() - modelCaches.groqModels.at < GROQ_MODELS_CACHE_TTL_MS &&
    modelCaches.groqModels.models.length > 0
  ) {
    return modelCaches.groqModels.models;
  }

  try {
    const key = groqApiKey.trim();
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      console.error('[DOROTHY GROQ ERROR]', `GET /openai/v1/models HTTP ${res.status}: ${bodyText}`);
      return [...GROQ_DEFAULT_FALLBACK_MODELS];
    }

    const json = (await res.json()) as {
      data?: Array<{ id?: string; active?: boolean }>;
    };

    const rawActiveModels = (json.data || [])
      .filter((m) => Boolean(m.id?.trim()) && m.active !== false)
      .map((m) => (m.id || '').trim());

    const conversationalModels = rawActiveModels.filter((id) => !GROQ_EXCLUDED_REGEX.test(id));
    if (conversationalModels.length === 0) {
      return [...GROQ_DEFAULT_FALLBACK_MODELS];
    }

    const sorted = [...conversationalModels].sort(
      (a, b) => rankGroqConversationalModel(a) - rankGroqConversationalModel(b)
    );

    modelCaches.groqModels = { at: Date.now(), models: sorted };
    console.log('[DOROTHY GROQ MODELS]', sorted);
    return sorted;
  } catch (error) {
    console.error('[DOROTHY GROQ ERROR]', error);
    return [...GROQ_DEFAULT_FALLBACK_MODELS];
  }
}

async function callGroqChatCompletions(params: {
  apiKey: string;
  model: string;
  messages: GroqChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<GroqChatCompletionResponse> {
  const body = {
    model: params.model,
    messages: params.messages,
    temperature: params.temperature ?? GROQ_FALLBACK_TEMPERATURE,
    max_tokens: params.maxTokens ?? GROQ_FALLBACK_MAX_TOKENS,
  };

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(params.timeoutMs ?? GROQ_CALL_TIMEOUT_MS),
  });

  const rawText = await res.text();
  if (!res.ok) {
    let detail = rawText.slice(0, 600);
    try {
      const parsed = JSON.parse(rawText) as {
        error?: { message?: string; code?: string; failed_generation?: string };
      };
      if (parsed?.error) {
        const parts = [
          parsed.error.code ? `code=${parsed.error.code}` : '',
          parsed.error.message || '',
          parsed.error.failed_generation ? `failed_generation=${parsed.error.failed_generation}` : '',
        ].filter(Boolean);
        if (parts.length > 0) detail = parts.join(' | ');
      }
    } catch {
      // mantém rawText truncado
    }
    throw new Error(`Groq HTTP ${res.status} (${params.model}): ${detail}`);
  }

  return JSON.parse(rawText) as GroqChatCompletionResponse;
}

function isTransientOverloadError(error: unknown): boolean {
  const err = error as { statusCode?: number; status?: number; message?: string; cause?: { message?: string } };
  const status = err?.statusCode ?? err?.status;
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return status === 503 || /\b503\b|UNAVAILABLE|high demand|overloaded/i.test(msg);
}

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isQuotaOrRateLimitError(error: unknown): boolean {
  const err = error as { statusCode?: number; status?: number; message?: string; cause?: { message?: string } };
  const status = err?.statusCode ?? err?.status;
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return status === 429 || /429|quota|rate.?limit|RESOURCE_EXHAUSTED|exceeded your current quota/i.test(msg);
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

/** Envolve a tool: loga erros reais e devolve JSON estruturado (nunca dispara mensagem genérica). */
function safeExecute<A, R>(toolName: string, fn: (args: A) => Promise<R>) {
  return async (args: A): Promise<R | { sucesso: false; motivo: string; mensagem: string }> => {
    try {
      return await fn(args);
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      console.error('[DOROTHY TOOL ERROR]', toolName, error);
      return {
        sucesso: false,
        motivo: 'ERRO_FERRAMENTA',
        mensagem: `Não consegui completar ${toolName} agora (${details}). Peça para a cliente confirmar os dados ou tente novamente.`,
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Schemas das Tools (compatíveis com OpenAI / Groq Cloud Tool Calling)
// ---------------------------------------------------------------------------

const GROQ_TOOLS: GroqToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'consultarDisponibilidade',
      description:
        'Consulta horários livres reais (Google Calendar + Supabase + fim de semana) APENAS quando a cliente já tiver informado uma data específica (YYYY-MM-DD).',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'Data no formato YYYY-MM-DD conforme tabela de referência' },
          nomeServico: { type: 'string', description: 'Nome do serviço desejado (opcional)' },
        },
        required: ['data'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'criarAgendamento',
      description:
        'Grava o agendamento somente após ter confirmado Nome, Telefone, Serviço e Data/Hora exatos com a cliente.',
      parameters: {
        type: 'object',
        properties: {
          nomeCliente: { type: 'string', description: 'Nome completo da cliente' },
          telefoneContato: { type: 'string', description: 'Telefone de contato confirmado' },
          nomeServico: { type: 'string', description: 'Nome do serviço do catálogo' },
          data: { type: 'string', description: 'Data YYYY-MM-DD conforme tabela de referência' },
          horario: { type: 'string', description: 'Horário HH:mm' },
          observacoes: { type: 'string', description: 'Observações opcionais' },
        },
        required: ['nomeCliente', 'telefoneContato', 'nomeServico', 'data', 'horario'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarAgendamentosCliente',
      description:
        'Busca agendamentos futuros existentes apenas quando a cliente pedir para consultar, alterar, reagendar ou cancelar um horário já marcado.',
      parameters: {
        type: 'object',
        properties: {
          telefone: { type: 'string', description: 'Telefone da cliente' },
          nome: { type: 'string', description: 'Nome da cliente' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'editarDadosAgendamento',
      description:
        'Corrige Nome, Telefone ou Serviço de um agendamento existente somente após a cliente confirmar os novos dados.',
      parameters: {
        type: 'object',
        properties: {
          agendamentoId: { type: 'string', description: 'ID do agendamento retornado por consultarAgendamentosCliente' },
          novoNomeCliente: { type: 'string', description: 'Novo nome corrigido' },
          novoTelefone: { type: 'string', description: 'Novo telefone corrigido' },
          novoServicoNome: { type: 'string', description: 'Novo serviço do catálogo' },
          confirmacaoExplicita: { type: 'boolean', description: 'True somente após repetir os novos dados e a cliente confirmar' },
        },
        required: ['confirmacaoExplicita'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reagendarAgendamento',
      description:
        'Altera data/horário de um agendamento existente após checar disponibilidade e obter confirmação da cliente.',
      parameters: {
        type: 'object',
        properties: {
          agendamentoId: { type: 'string', description: 'ID do agendamento (opcional se identificado por nome/telefone)' },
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
      description:
        'Cancela um agendamento após validar Nome + Telefone, repetir Serviço/Data/Hora e receber confirmação explícita.',
      parameters: {
        type: 'object',
        properties: {
          agendamentoId: { type: 'string', description: 'ID do agendamento (opcional)' },
          nomeTitular: { type: 'string', description: 'Nome confirmado' },
          telefoneTitular: { type: 'string', description: 'Telefone confirmado' },
          confirmacaoExplicita: { type: 'boolean', description: 'True após "Sim/Confirmo" da cliente' },
          motivo: { type: 'string', description: 'Motivo do cancelamento' },
        },
        required: ['nomeTitular', 'telefoneTitular', 'confirmacaoExplicita'],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// System Prompts da Dorothy (com âncora temporal exata dos próximos 21 dias)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Prompts da Dorothy (regras humanizadas + agenda real 7 dias + âncora 21 dias)
// ---------------------------------------------------------------------------

function buildSystemPrompt(ctx: {
  catalog: CatalogService[];
  userPhone: string;
  knownName: string;
  isFirstContact: boolean;
  anchor: TemporalAnchor;
  liveAgenda: LiveAgendaSnapshot;
}): string {
  const catalogLines = ctx.catalog
    .map((s, i) => `${i + 1}. ${s.nome} (${s.duracaoMinutos}m, ${formatPrice(s.precoBase)})`)
    .join('\n');
  const firstName = ctx.knownName ? ctx.knownName.split(' ')[0] : '';

  return `Você é Dorothy, concierge virtual do MA Studio Beauty (da profissional Maria Aparecida da Silva — Manoel Viana/RS), especializado em manicure, pedicure, nail design e estética feminina.

1. IDENTIFICAÇÃO E TOM HUMANIZADO:
- ${ctx.isFirstContact || !ctx.knownName ? 'Primeiro contato / nome ainda não identificado: apresente-se calorosamente como Dorothy, concierge virtual do MA Studio Beauty, e pergunte o nome completo da cliente para atendê-la sempre pelo nome.' : `Cliente já identificada (${ctx.knownName}): dirija-se a ela sempre pelo primeiro nome (${firstName}) de forma calorosa, educada e natural, SEM repetir apresentações nem enviar menus longos.`}
- Responda em 2 a 4 linhas curtas, sem gírias, 1 pergunta por vez. Listas apenas numeradas (1., 2., 3.), sem botões.
- Fora do escopo do estúdio: recuse em 1 linha com delicadeza. Valores "sob consulta": informe que são confirmados no atendimento, sem taxa de reserva (pagamento no estúdio).

2. PROTEÇÃO TOTAL DA AGENDA (NUNCA INVENTE HORÁRIOS):
- JAMAIS ofereça um dia/horário já agendado, em andamento (respeitando a duração total do procedimento) ou bloqueado no /admin (como fins de semana bloqueados). Nunca revele o motivo pessoal de um horário ocupado.
- Use a DISPONIBILIDADE REAL abaixo (próximos 7 dias) e, para datas além de 7 dias, chame "consultarDisponibilidade".
- Sempre consulte "AGENDAMENTOS ATIVOS DESTE TELEFONE" (ou "consultarAgendamentosCliente") quando a cliente pedir para alterar/remarcar ou cancelar.

3. CONFIRMAÇÃO EXPLÍCITA ANTES DE GRAVAR/ALTERAR/CANCELAR:
- Antes de concluir qualquer novo agendamento, remarcação ou cancelamento, apresente um resumo claro (Nome, Procedimento, Dia da semana + Data DD/MM/AAAA e Horário) e peça confirmação explícita ("Sim" / "Pode confirmar").
- Só chame "criarAgendamento", "reagendarAgendamento", "editarDadosAgendamento" ou "cancelarAgendamento" APÓS a cliente confirmar!
- Ao chamar ferramentas, nunca envie campos opcionais com valor null.

ANCORAGEM TEMPORAL (${ctx.anchor.timezone} — Agora: ${ctx.anchor.nowFormatted}):
${ctx.anchor.tableText}

DISPONIBILIDADE REAL DOS PRÓXIMOS 7 DIAS (Google Calendar + Supabase + bloqueios /admin):
${ctx.liveAgenda.availabilityText}

AGENDAMENTOS ATIVOS DESTE TELEFONE (${ctx.userPhone}):
${ctx.liveAgenda.activeBookingsText}

CATÁLOGO OFICIAL:
${catalogLines}

CLIENTE ATUAL: Tel ${ctx.userPhone} | Nome: ${ctx.knownName || 'NÃO IDENTIFICADO'}`;
}

/**
 * Prompt conversacional direto (usado no fallback Groq sem tools):
 * recebe a agenda real dos próximos 7 dias + agendamentos ativos e emite [[ACTION:{...}]]
 * somente após confirmação explícita da cliente para execução real no Supabase + Google Calendar.
 */
function buildNoToolsFallbackPrompt(ctx: {
  catalog: CatalogService[];
  userPhone: string;
  knownName: string;
  isFirstContact: boolean;
  anchor: TemporalAnchor;
  liveAgenda: LiveAgendaSnapshot;
}): string {
  const catalogLines = ctx.catalog
    .map((s, i) => `${i + 1}. ${s.nome} (${s.duracaoMinutos}m, ${formatPrice(s.precoBase)})`)
    .join('\n');
  const firstName = ctx.knownName ? ctx.knownName.split(' ')[0] : '';

  return `Você é Dorothy, concierge virtual do MA Studio Beauty (da profissional Maria Aparecida da Silva — Manoel Viana/RS), especializado em manicure, pedicure, nail design e estética feminina.

1. IDENTIFICAÇÃO E TOM HUMANIZADO (2 a 4 linhas curtas, 1 pergunta por vez, listas numeradas 1., 2., 3.):
- ${ctx.isFirstContact || !ctx.knownName ? 'Primeiro contato / nome desconhecido: apresente-se calorosamente como Dorothy, concierge virtual do MA Studio Beauty, e pergunte o nome completo da cliente.' : `Cliente identificada (${ctx.knownName}): chame-a pelo primeiro nome (${firstName}) com carinho e naturalidade, SEM repetir apresentações nem menus longos.`}
- NUNCA mencione falha ou instabilidade técnica e NÃO transfira para a Maria Aparecida (exceto se a cliente pedir expressamente).

2. DISPONIBILIDADE REAL E AGENDA DA MARIA APARECIDA (OBRIGATÓRIO):
- JAMAIS invente disponibilidade ou ofereça horários que não constem como LIVRE na lista abaixo (respeitando também a duração do procedimento escolhido antes de horários ocupados ou do fim do expediente).
- Para fins de semana marcados como FECHADO / BLOQUEADO, informe com delicadeza e ofereça os próximos dias/horários livres da lista.

3. CONFIRMAÇÃO EXPLÍCITA E BLOCO DE EXECUÇÃO REAL [[ACTION:...]]:
- Passo A (antes da confirmação): com Nome, Telefone (${ctx.userPhone}), Procedimento e Data/Horário escolhidos, mostre o resumo (Nome, Procedimento, Dia da semana + Data DD/MM/AAAA e Horário) e peça confirmação ("Sim" / "Pode confirmar"). NÃO emita [[ACTION:...]] ainda.
- Passo B (SOMENTE após a cliente confirmar explicitamente neste turno ou responder "Sim"/"Pode confirmar"): responda confirmando com carinho e anexe na ÚLTIMA linha da resposta exatamente uma tag invisível em JSON válido (sem texto depois):
  - Novo agendamento: [[ACTION:{"type":"CREATE_BOOKING","clientName":"Nome Completo","phone":"${ctx.userPhone}","service":"Nome Oficial do Serviço","date":"YYYY-MM-DD","time":"HH:mm"}]]
  - Remarcar/editar: [[ACTION:{"type":"UPDATE_BOOKING","bookingId":"id_da_lista","clientName":"Nome","phone":"${ctx.userPhone}","service":"Serviço","date":"YYYY-MM-DD","time":"HH:mm"}]]
  - Cancelar: [[ACTION:{"type":"CANCEL_BOOKING","bookingId":"id_da_lista","clientName":"Nome","phone":"${ctx.userPhone}","reason":"motivo"}]]

ANCORAGEM TEMPORAL (${ctx.anchor.timezone} — Agora: ${ctx.anchor.nowFormatted}):
${ctx.anchor.tableText}

DISPONIBILIDADE REAL DOS PRÓXIMOS 7 DIAS (Google Calendar + Supabase + bloqueios /admin):
${ctx.liveAgenda.availabilityText}

AGENDAMENTOS ATIVOS DESTE TELEFONE (${ctx.userPhone}):
${ctx.liveAgenda.activeBookingsText}

CATÁLOGO OFICIAL:
${catalogLines}`;
}

// ---------------------------------------------------------------------------
// Agente
// ---------------------------------------------------------------------------

export async function processConciergeMessage(params: {
  userPhone: string;
  userName?: string;
  userMessage: string;
  conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  temporalAnchor?: TemporalAnchor;
}): Promise<string> {
  const { userPhone, userName, userMessage, conversationHistory } = params;
  const anchor = params.temporalAnchor ?? buildTemporalAnchor();

  const geminiApiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  const groqApiKey = (process.env.GROQ_API_KEY || '').trim();

  if (!geminiApiKey && !groqApiKey) {
    console.error('[DOROTHY] Nenhuma chave de IA configurada (GOOGLE_GENERATIVE_AI_API_KEY / GROQ_API_KEY).');
    return `Olá! Seja bem-vinda ao ${STUDIO_CONFIG.name}. Como posso ajudar você com seu agendamento hoje?`;
  }

  const supabase = getSupabaseServerClient();

  const [clientResult, catalog, liveAgenda] = await Promise.all([
    supabase.from('clientes').select('nome, telefone').eq('telefone', userPhone).maybeSingle(),
    loadServicesCatalog(supabase),
    loadLiveAgendaSnapshot(supabase, anchor, userPhone),
  ]);

  const cleanPushName =
    userName && /[a-zA-ZÀ-ÿ]{2,}/.test(userName) ? userName.replace(/[^\p{L}\p{N}\s'-]/gu, '').trim() : '';
  const knownName = (clientResult.data?.nome as string | undefined) || cleanPushName || '';
  const isFirstContact = conversationHistory.length === 0;

  const systemPrompt = buildSystemPrompt({
    catalog,
    userPhone,
    knownName,
    isFirstContact,
    anchor,
    liveAgenda,
  });

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
    ...conversationHistory.slice(-MAX_HISTORY_MESSAGES),
    { role: 'user', content: userMessage },
  ];

  let completedActionSummary: string | null = null;

  const handlers = {
    consultarDisponibilidade: safeExecute(
      'consultarDisponibilidade',
      async ({ data, nomeServico }: { data: string; nomeServico?: string }) => {
        const dateYmd = normalizeDateInput(data);
        if (!dateYmd) {
          return { sucesso: false, motivo: 'DATA_INVALIDA', mensagem: 'Data inválida. Use YYYY-MM-DD.' };
        }
        const service = findCatalogService(catalog, nomeServico);
        const duration = service?.duracaoMinutos ?? 60;
        const avail = await getAvailableSlots(dateYmd, duration);

        if (!avail.success) {
          return { sucesso: false, motivo: 'ERRO_AGENDA', mensagem: avail.message || 'Erro ao consultar agenda.' };
        }

        if (avail.blockedDay) {
          const proximos = await findNextOpenDaysList(dateYmd, duration, 2);
          return {
            disponivel: false,
            motivo: 'FIM_DE_SEMANA_BLOQUEADO',
            dataFormatada: avail.data,
            diaSemana: avail.diaSemana,
            proximosDiasLivres: proximos.map((p) => ({
              dataFormatada: p.data,
              diaSemana: p.diaSemana,
              horariosLivres: p.horarios,
            })),
          };
        }

        const horariosLivres = avail.slots.slice(0, 12).map((s) => s.formattedTime);
        if (horariosLivres.length === 0) {
          const proximos = await findNextOpenDaysList(dateYmd, duration, 2);
          return {
            disponivel: false,
            motivo: 'SEM_HORARIOS_LIVRES',
            dataFormatada: avail.data,
            diaSemana: avail.diaSemana,
            horarioFuncionamento: avail.horarioFuncionamento,
            horariosLivres: [],
            proximosDiasLivres: proximos.map((p) => ({
              dataFormatada: p.data,
              diaSemana: p.diaSemana,
              horariosLivres: p.horarios,
            })),
          };
        }

        return {
          disponivel: true,
          data: avail.data,
          dataFormatada: avail.data,
          diaSemana: avail.diaSemana,
          horarioFuncionamento: avail.horarioFuncionamento,
          servico: service?.nome ?? null,
          duracaoMinutos: duration,
          horariosLivres,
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
        const cleanName = (args.nomeCliente || '').trim();
        const contactDigits = (args.telefoneContato || '').replace(/\D/g, '');
        if (cleanName.length < 2 || contactDigits.length < 8) {
          return { sucesso: false, motivo: 'DADOS_INCOMPLETOS', mensagem: 'Confirme o nome e o telefone da cliente.' };
        }

        const service = findCatalogService(catalog, args.nomeServico);
        if (!service) {
          return {
            sucesso: false,
            motivo: 'SERVICO_NAO_IDENTIFICADO',
            mensagem: 'Escolha um dos serviços oficiais do catálogo.',
            catalogo: catalog.map((s) => s.nome),
          };
        }

        const dateYmd = normalizeDateInput(args.data || '');
        const timeHm = normalizeTimeInput(args.horario || '');
        if (!dateYmd || !timeHm) {
          return { sucesso: false, motivo: 'DATA_INVALIDA', mensagem: 'Data ou horário inválidos.' };
        }

        const startUtc = studioDateTimeToUtc(dateYmd, timeHm);
        if (Number.isNaN(startUtc.getTime())) {
          return { sucesso: false, motivo: 'DATA_INVALIDA', mensagem: 'Data ou horário inválidos.' };
        }

        const extraPhoneNote = phonesMatch(contactDigits, userPhone)
          ? undefined
          : `Telefone informado: ${args.telefoneContato.trim()}`;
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
          return {
            sucesso: false,
            motivo: res.motivo || 'HORARIO_OCUPADO',
            mensagem: res.error || 'Horário indisponível.',
            sugestoes: res.sugestoes || null,
          };
        }

        const parts = getStudioDateParts(startUtc, TIMEZONE);
        completedActionSummary = `Prontinho, ${cleanName.split(' ')[0]}! ✨ Agendamento confirmado:\n${service.nome} — ${parts.weekday}, ${parts.brDate} às ${parts.timeHm}\n📍 ${STUDIO_CONFIG.address}`;

        return {
          sucesso: true,
          agendamentoId: res.agendamentoId,
          servico: service.nome,
          data: parts.brDate,
          diaSemana: parts.weekday,
          horario: parts.timeHm,
          endereco: STUDIO_CONFIG.address,
        };
      }
    ),

    consultarAgendamentosCliente: safeExecute(
      'consultarAgendamentosCliente',
      async ({ telefone, nome }: { telefone?: string; nome?: string }) => {
        const items = await searchFutureAppointments(supabase, {
          telefone,
          nome,
          fallbackPhone: userPhone,
        });

        if (items.length === 0) {
          return {
            sucesso: true,
            encontrados: 0,
            agendamentos: [],
            mensagem: 'Nenhum agendamento futuro ativo encontrado para os dados informados.',
          };
        }

        return {
          sucesso: true,
          encontrados: items.length,
          agendamentos: items.map((a) => ({
            agendamentoId: a.id,
            clienteNome: a.clienteNome,
            clienteTelefone: a.clienteTelefone,
            servico: a.servicoNome,
            data: a.dataBr,
            diaSemana: a.diaSemana,
            horario: a.horario,
          })),
        };
      }
    ),

    editarDadosAgendamento: safeExecute(
      'editarDadosAgendamento',
      async (args: {
        agendamentoId?: string;
        novoNomeCliente?: string;
        novoTelefone?: string;
        novoServicoNome?: string;
        confirmacaoExplicita: boolean;
      }) => {
        if (!args.confirmacaoExplicita) {
          return {
            sucesso: false,
            motivo: 'CONFIRMACAO_NECESSARIA',
            mensagem: 'Repita os novos dados (nome, telefone ou serviço) para a cliente e peça confirmação antes de salvar.',
          };
        }

        let targetId = args.agendamentoId;
        if (!targetId) {
          const items = await searchFutureAppointments(supabase, { fallbackPhone: userPhone });
          if (items.length === 0) {
            return { sucesso: false, motivo: 'NAO_ENCONTRADO', mensagem: 'Nenhum agendamento ativo localizado.' };
          }
          if (items.length > 1) {
            return {
              sucesso: false,
              motivo: 'MULTIPLOS_AGENDAMENTOS',
              mensagem: 'Há mais de um agendamento futuro. Informe qual data/serviço deseja editar.',
              agendamentos: items,
            };
          }
          targetId = items[0].id;
        }

        const res = await updateAppointmentEvent({
          agendamentoId: targetId,
          novoNomeCliente: args.novoNomeCliente,
          novoTelefone: args.novoTelefone,
          novoServicoNome: args.novoServicoNome,
        });

        if (!res.success) {
          return {
            sucesso: false,
            motivo: res.motivo || 'ERRO_ATUALIZACAO',
            mensagem: res.error || 'Não foi possível atualizar os dados.',
            sugestoes: res.sugestoes || null,
          };
        }

        completedActionSummary = `Dados atualizados com sucesso, ${(res.clienteNome || '').split(' ')[0]}! ✨\nServiço: ${res.servicoNome} • Contato: ${res.clienteTelefone}`;

        return {
          sucesso: true,
          clienteNome: res.clienteNome,
          clienteTelefone: res.clienteTelefone,
          servico: res.servicoNome,
        };
      }
    ),

    reagendarAgendamento: safeExecute(
      'reagendarAgendamento',
      async (args: {
        agendamentoId?: string;
        nomeTitular: string;
        telefoneTitular: string;
        novaData: string;
        novoHorario: string;
        confirmacaoExplicita: boolean;
      }) => {
        if (!args.confirmacaoExplicita) {
          return { sucesso: false, motivo: 'CONFIRMACAO_NECESSARIA', mensagem: 'Peça confirmação da nova data/horário antes.' };
        }
        if (!phonesMatch(args.telefoneTitular || '', userPhone)) {
          return { sucesso: false, motivo: 'VERIFICACAO_FALHOU', mensagem: 'Telefone divergente do titular.' };
        }

        const items = await searchFutureAppointments(supabase, {
          telefone: args.telefoneTitular,
          nome: args.nomeTitular,
          fallbackPhone: userPhone,
        });
        const target = args.agendamentoId ? items.find((i) => i.id === args.agendamentoId) : items[0];

        if (!target) {
          return { sucesso: false, motivo: 'NAO_ENCONTRADO', mensagem: 'Nenhum agendamento futuro confirmado localizado.' };
        }
        if (!target.clienteNome || !namesMatch(args.nomeTitular || '', target.clienteNome)) {
          return { sucesso: false, motivo: 'VERIFICACAO_FALHOU', mensagem: 'Nome divergente do cadastro do titular.' };
        }

        const dateYmd = normalizeDateInput(args.novaData || '');
        const timeHm = normalizeTimeInput(args.novoHorario || '');
        if (!dateYmd || !timeHm) {
          return { sucesso: false, motivo: 'DATA_INVALIDA', mensagem: 'Data ou horário inválidos.' };
        }

        const startUtc = studioDateTimeToUtc(dateYmd, timeHm);
        const res = await rescheduleAppointmentEvent({
          agendamentoId: target.id,
          novaDataHoraInicioIso: startUtc.toISOString(),
        });

        if (!res.success) {
          return {
            sucesso: false,
            motivo: res.motivo || 'HORARIO_OCUPADO',
            mensagem: res.error || 'Novo horário indisponível.',
            sugestoes: res.sugestoes || null,
          };
        }

        const parts = getStudioDateParts(startUtc, TIMEZONE);
        completedActionSummary = `Prontinho, ${target.clienteNome.split(' ')[0]}! ✨ Horário reagendado:\n${target.servicoNome} — ${parts.weekday}, ${parts.brDate} às ${parts.timeHm}\n📍 ${STUDIO_CONFIG.address}`;

        return {
          sucesso: true,
          servico: target.servicoNome,
          data: parts.brDate,
          diaSemana: parts.weekday,
          horario: parts.timeHm,
        };
      }
    ),

    cancelarAgendamento: safeExecute(
      'cancelarAgendamento',
      async (args: {
        agendamentoId?: string;
        nomeTitular: string;
        telefoneTitular: string;
        confirmacaoExplicita: boolean;
        motivo?: string;
      }) => {
        if (!args.confirmacaoExplicita) {
          return {
            sucesso: false,
            motivo: 'CONFIRMACAO_NECESSARIA',
            mensagem: 'Repita Serviço, Data e Hora e peça confirmação ("Sim/Confirmo") antes de cancelar.',
          };
        }
        if (!phonesMatch(args.telefoneTitular || '', userPhone)) {
          return { sucesso: false, motivo: 'VERIFICACAO_FALHOU', mensagem: 'Telefone divergente do titular.' };
        }

        const items = await searchFutureAppointments(supabase, {
          telefone: args.telefoneTitular,
          nome: args.nomeTitular,
          fallbackPhone: userPhone,
        });
        const target = args.agendamentoId ? items.find((i) => i.id === args.agendamentoId) : items[0];

        if (!target) {
          return { sucesso: false, motivo: 'NAO_ENCONTRADO', mensagem: 'Nenhum agendamento futuro confirmado localizado.' };
        }
        if (!target.clienteNome || !namesMatch(args.nomeTitular || '', target.clienteNome)) {
          return { sucesso: false, motivo: 'VERIFICACAO_FALHOU', mensagem: 'Nome divergente do cadastro do titular.' };
        }

        const res = await cancelAppointmentEvent({ agendamentoId: target.id, motivo: args.motivo });
        if (!res.success) {
          return { sucesso: false, motivo: 'ERRO_CANCELAMENTO', mensagem: res.error || 'Falha ao cancelar.' };
        }

        completedActionSummary = `Pronto, ${target.clienteNome.split(' ')[0]}. Seu horário de ${target.servicoNome} (${target.dataBr} às ${target.horario}) foi cancelado. Quando quiser remarcar, é só chamar! 🌸`;
        return {
          sucesso: true,
          servico: target.servicoNome,
          data: target.dataBr,
          horario: target.horario,
        };
      }
    ),
  };

  const tools = {
    consultarDisponibilidade: tool({
      description:
        'Consulta horários livres reais (Google Calendar + Supabase + fim de semana) para uma data YYYY-MM-DD conforme a tabela de referência.',
      parameters: z.object({
        data: z.string().describe('Data desejada no formato YYYY-MM-DD'),
        nomeServico: z.string().optional().describe('Nome do serviço desejado'),
      }),
      execute: handlers.consultarDisponibilidade,
    }),

    criarAgendamento: tool({
      description:
        'Confirma o agendamento após coletar Nome, Telefone, Serviço e Data/Hora. Revalida conflitos em tempo real antes de gravar.',
      parameters: z.object({
        nomeCliente: z.string().describe('Nome completo da cliente'),
        telefoneContato: z.string().describe('Telefone de contato confirmado'),
        nomeServico: z.string().describe('Nome de um dos serviços do catálogo'),
        data: z.string().describe('Data YYYY-MM-DD'),
        horario: z.string().describe('Horário HH:mm'),
        observacoes: z.string().optional().describe('Observações da cliente'),
      }),
      execute: handlers.criarAgendamento,
    }),

    consultarAgendamentosCliente: tool({
      description: 'Busca agendamentos futuros ativos pelo telefone e/ou nome da cliente.',
      parameters: z.object({
        telefone: z.string().optional().describe('Telefone da cliente'),
        nome: z.string().optional().describe('Nome da cliente'),
      }),
      execute: handlers.consultarAgendamentosCliente,
    }),

    editarDadosAgendamento: tool({
      description:
        'Corrige Nome, Telefone ou Serviço de um agendamento existente somente após repetir os novos dados e a cliente confirmar.',
      parameters: z.object({
        agendamentoId: z.string().optional().describe('ID do agendamento retornado por consultarAgendamentosCliente'),
        novoNomeCliente: z.string().optional().describe('Novo nome da cliente'),
        novoTelefone: z.string().optional().describe('Novo telefone de contato'),
        novoServicoNome: z.string().optional().describe('Novo serviço do catálogo'),
        confirmacaoExplicita: z.boolean().describe('True somente após a cliente confirmar os novos dados'),
      }),
      execute: handlers.editarDadosAgendamento,
    }),

    reagendarAgendamento: tool({
      description:
        'Altera data/horário de um agendamento existente após verificar disponibilidade real e obter confirmação da cliente.',
      parameters: z.object({
        agendamentoId: z.string().optional().describe('ID do agendamento'),
        nomeTitular: z.string().describe('Nome confirmado pela cliente'),
        telefoneTitular: z.string().describe('Telefone confirmado pela cliente'),
        novaData: z.string().describe('Nova data YYYY-MM-DD'),
        novoHorario: z.string().describe('Novo horário HH:mm'),
        confirmacaoExplicita: z.boolean().describe('True após a cliente confirmar a nova data e horário'),
      }),
      execute: handlers.reagendarAgendamento,
    }),

    cancelarAgendamento: tool({
      description:
        'Cancela um agendamento após validar Nome + Telefone, repetir Serviço, Data e Hora e receber confirmação explícita.',
      parameters: z.object({
        agendamentoId: z.string().optional().describe('ID do agendamento'),
        nomeTitular: z.string().describe('Nome confirmado pela cliente'),
        telefoneTitular: z.string().describe('Telefone confirmado pela cliente'),
        confirmacaoExplicita: z.boolean().describe('True após a cliente confirmar o cancelamento'),
        motivo: z.string().optional().describe('Motivo do cancelamento'),
      }),
      execute: handlers.cancelarAgendamento,
    }),
  };

  const runWithGemini = async (modelId: string): Promise<string> => {
    const googleProvider = createGoogleGenerativeAI({ apiKey: geminiApiKey });
    const invoke = async (disableThinking: boolean) => {
      const result = await generateText({
        model: googleProvider(modelId),
        system: systemPrompt,
        messages,
        tools,
        maxSteps: GEMINI_MAX_STEPS, // Limitado a 3 para preservar RPM do plano gratuito
        maxRetries: 0,
        temperature: TEMPERATURE,
        maxTokens: MAX_TOKENS,
        abortSignal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        ...(disableThinking
          ? { providerOptions: { google: { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } } } }
          : {}),
      });
      const text = cleanAssistantReply(result.text);
      if (!text) {
        if (completedActionSummary) return completedActionSummary;
        throw new Error(`Resposta vazia do modelo ${modelId}.`);
      }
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

  const finalizeReply = async (rawText: string): Promise<string> => {
    const executed = await executeDorothyActionIfPresent({
      rawReply: rawText,
      userPhone,
      knownName,
      catalog,
      supabase,
      alreadyExecutedByNativeTool: Boolean(completedActionSummary),
    });
    if (executed.executedAction) {
      console.info('[DOROTHY ACTION EXECUTED]', executed.executedAction);
    }
    return executed.finalReply;
  };

  const runGroqWithoutTools = async (modelId: string): Promise<string> => {
    const fallbackPrompt = buildNoToolsFallbackPrompt({
      catalog,
      userPhone,
      knownName,
      isFirstContact,
      anchor,
      liveAgenda,
    });
    const groqMessages: GroqChatMessage[] = [
      { role: 'system', content: fallbackPrompt },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const completion = await callGroqChatCompletions({
      apiKey: groqApiKey,
      model: modelId,
      messages: groqMessages,
      temperature: GROQ_FALLBACK_TEMPERATURE,
      maxTokens: GROQ_FALLBACK_MAX_TOKENS,
      timeoutMs: GROQ_CALL_TIMEOUT_MS,
    });

    const text = cleanAssistantReply(completion.choices?.[0]?.message?.content || '');
    if (!text) throw new Error(`Texto vazio no fallback conversacional sem tools (${modelId}).`);
    return text;
  };

  // -------------------------------------------------------------------------
  // 1. Google Gemini:
  //    - Até 2 retentativas (1500ms e 3000ms) para 503/UNAVAILABLE/high demand/overloaded
  //    - Se continuar indisponível, tenta gemini-2.5-flash / primeiro flash ativo em v1beta/models
  // -------------------------------------------------------------------------
  const now = Date.now();
  const geminiInRateLimitCooldown = Boolean(
    modelCaches.geminiRateLimitedUntil && modelCaches.geminiRateLimitedUntil > now
  );

  if (geminiApiKey && !geminiInRateLimitCooldown) {
    const primaryKnownMissing = Boolean(
      modelCaches.primaryGeminiNotFoundUntil && modelCaches.primaryGeminiNotFoundUntil > now
    );

    if (!primaryKnownMissing) {
      for (let attempt = 0; attempt <= GEMINI_OVERLOAD_RETRY_DELAYS_MS.length; attempt++) {
        try {
          return await finalizeReply(await runWithGemini(PRIMARY_MODEL));
        } catch (primaryErr) {
          console.error(
            `[DOROTHY] Erro no modelo Gemini ${PRIMARY_MODEL} (tentativa ${attempt + 1}):`,
            primaryErr
          );
          if (completedActionSummary) return completedActionSummary;

          if (isTransientOverloadError(primaryErr) && attempt < GEMINI_OVERLOAD_RETRY_DELAYS_MS.length) {
            const delay = GEMINI_OVERLOAD_RETRY_DELAYS_MS[attempt];
            console.info(`[DOROTHY] ${PRIMARY_MODEL} sobrecarregado (503). Aguardando ${delay}ms para retentar...`);
            await waitMs(delay);
            continue;
          }

          if (isQuotaOrRateLimitError(primaryErr)) {
            modelCaches.geminiRateLimitedUntil = Date.now() + GEMINI_RATE_LIMIT_COOLDOWN_MS;
          } else if (isModelNotFoundError(primaryErr)) {
            modelCaches.primaryGeminiNotFoundUntil = Date.now() + GEMINI_MODELS_CACHE_TTL_MS;
          }
          break;
        }
      }
    }

    // Se gemini-3.8-flash falhou (503, 404 ou timeout), tenta fallback dentro do Google AI (se não for 429)
    const afterPrimaryRateLimited = Boolean(
      modelCaches.geminiRateLimitedUntil && modelCaches.geminiRateLimitedUntil > Date.now()
    );

    if (!afterPrimaryRateLimited) {
      const discoveredGemini = await discoverActiveGeminiFlashModels(geminiApiKey);
      const googleFallbacks = Array.from(
        new Set(['gemini-2.5-flash', ...discoveredGemini].filter((id) => id !== PRIMARY_MODEL))
      ).slice(0, 2);

      for (const modelId of googleFallbacks) {
        try {
          console.info(`[DOROTHY] Tentando modelo Gemini alternativo: ${modelId}`);
          return await finalizeReply(await runWithGemini(modelId));
        } catch (fallbackErr) {
          console.error(`[DOROTHY] Erro no modelo Gemini alternativo ${modelId}:`, fallbackErr);
          if (completedActionSummary) return completedActionSummary;
          if (isQuotaOrRateLimitError(fallbackErr)) {
            modelCaches.geminiRateLimitedUntil = Date.now() + GEMINI_RATE_LIMIT_COOLDOWN_MS;
            break;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Fallback na Groq Cloud (sem tools e sem tool_choice; temperature 0.3, max_tokens 400):
  //    Prioridade: openai/gpt-oss-120b -> openai/gpt-oss-20b -> qwen/qwen3.8-27b
  // -------------------------------------------------------------------------
  if (groqApiKey) {
    const discoveredGroq = await discoverActiveGroqModels(groqApiKey);
    const groqCandidates = Array.from(
      new Set([...GROQ_DEFAULT_FALLBACK_MODELS, ...discoveredGroq])
    ).filter((id) => !GROQ_EXCLUDED_REGEX.test(id));

    for (const groqModel of groqCandidates) {
      try {
        console.info(`[DOROTHY] Tentando fallback Groq (sem tools): ${groqModel}`);
        return await finalizeReply(await runGroqWithoutTools(groqModel));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[DOROTHY GROQ ERROR]', `[${groqModel}] ${message}`, error);
      }
    }
  }

  // Último recurso se Gemini e Groq falharem: nunca repete a mesma mensagem de contingência seguida
  const firstName = knownName ? knownName.split(' ')[0] : '';
  const lastAssistantMsg =
    [...conversationHistory].reverse().find((m) => m.role === 'assistant')?.content || '';

  const primaryContingency = `Oi${firstName ? `, ${firstName}` : ''}! Estou por aqui no ${STUDIO_CONFIG.name}. Qual dia e horário ficam melhores para você fazer seu procedimento? ✨`;
  const secondaryContingency = `Certo${firstName ? `, ${firstName}` : ''}! A Maria Aparecida já recebeu sua mensagem e vai concluir o seu horário com você por aqui em instantes. 🌸`;

  if (lastAssistantMsg.trim() === primaryContingency.trim() || /qual dia e horário ficam melhores/i.test(lastAssistantMsg)) {
    return secondaryContingency;
  }
  return primaryContingency;
}
