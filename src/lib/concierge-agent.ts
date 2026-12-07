import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { generateText, tool } from 'ai';
import Groq from 'groq-sdk';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'groq-sdk/resources/chat/completions';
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
import { getSupabaseServerClient } from './supabase';

// Primário direto no Google Gemini; fallback imediato e dinâmico na Groq Cloud.
const PRIMARY_MODEL = 'gemini-3.8-flash';
const DEFAULT_GEMINI_FALLBACKS = ['gemini-2.5-flash', 'gemini-2.0-flash'] as const;
const GROQ_EXCLUDED_REGEX = /whisper|tts|orpheus|guard|embed|distil/i;
const GEMINI_TIMEOUT_MS = 25_000;
const GROQ_TIMEOUT_MS = 15_000;
const OVERALL_AI_BUDGET_MS = 45_000;
const DISCOVERY_TIMEOUT_MS = 2_500;
const MAX_HISTORY_MESSAGES = 6;
const TEMPERATURE = 0.2;
const MAX_TOKENS = 380;
const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const SERVICES_CACHE_TTL_MS = 5 * 60 * 1000;

interface CatalogService {
  nome: string;
  slug: string;
  duracaoMinutos: number;
  precoBase: number | null;
  elegivelManutencao: boolean;
}

interface ActiveAppointmentItem {
  id: string;
  dataHoraInicio: string;
  dataBr: string;
  diaSemana: string;
  horario: string;
  clienteNome: string;
  clienteTelefone: string;
  servicoNome: string;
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
    const nowParts = getStudioDateParts(new Date(), TIMEZONE);
    const currentYear = Number(nowParts.isoDate.slice(0, 4));
    let year = br[3] ? Number(br[3]) : currentYear;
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

/**
 * Busca agendamentos futuros ativos (status !== 'cancelado') pelo telefone (normalizado)
 * e/ou nome da cliente.
 */
async function searchFutureAppointments(
  supabase: ReturnType<typeof getSupabaseServerClient>,
  params: { telefone?: string; nome?: string; fallbackPhone: string }
): Promise<ActiveAppointmentItem[]> {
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

  const results: ActiveAppointmentItem[] = [];
  for (const row of data || []) {
    const cliente = unwrapRel(
      row.clientes as { nome?: string; telefone?: string } | Array<{ nome?: string; telefone?: string }>
    );
    const servico = unwrapRel(row.servicos as { nome?: string } | Array<{ nome?: string }>);
    const cNome = (cliente?.nome || '').trim();
    const cTel = (cliente?.telefone || '').trim();

    const phoneOk = targetPhone ? phonesMatch(targetPhone, cTel) : false;
    const nameOk = targetName ? namesMatch(targetName, cNome) : false;

    if ((params.telefone && !phoneOk) && !(params.nome && nameOk)) continue;
    if (!params.telefone && params.nome && !nameOk) continue;
    if (!params.telefone && !params.nome && !phoneOk) continue;
    if (params.telefone && params.nome && !phoneOk && !nameOk) continue;

    const parts = getStudioDateParts(new Date(row.data_hora_inicio as string), TIMEZONE);
    results.push({
      id: row.id as string,
      dataHoraInicio: row.data_hora_inicio as string,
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

async function discoverActiveGeminiFlashModels(apiKey: string, timeoutMs: number): Promise<string[]> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(Math.min(DISCOVERY_TIMEOUT_MS, timeoutMs)) }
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

    return candidates.length > 0 ? candidates.slice(0, 1) : [...DEFAULT_GEMINI_FALLBACKS].slice(0, 1);
  } catch (err) {
    console.warn('[DOROTHY] Falha ao listar modelos Gemini em v1beta/models:', err);
    return [...DEFAULT_GEMINI_FALLBACKS].slice(0, 1);
  }
}

async function discoverActiveGroqModels(groqApiKey: string, timeoutMs: number): Promise<string[]> {
  try {
    const key = groqApiKey.trim();
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(Math.min(DISCOVERY_TIMEOUT_MS, timeoutMs)),
    });
    if (!res.ok) {
      console.error(`[DOROTHY] Falha ao consultar modelos da Groq (HTTP ${res.status}).`);
      return [];
    }

    const json = (await res.json()) as {
      data?: Array<{ id?: string; active?: boolean }>;
    };

    const rawActiveModels = (json.data || [])
      .filter((m) => Boolean(m.id?.trim()) && m.active !== false)
      .map((m) => (m.id || '').trim());

    const availableModels = rawActiveModels.filter((id) => !GROQ_EXCLUDED_REGEX.test(id));
    console.log('[DOROTHY GROQ MODELS]', availableModels);

    // Ordena modelos conversacionais Llama/Qwen primeiro, mantendo TODOS os IDs habilitados retornados pela API
    const rank = (id: string) => {
      const lower = id.toLowerCase();
      if (lower.includes('llama-3.3-70b')) return 0;
      if (lower.includes('llama-3.1-8b')) return 1;
      if (lower.includes('llama-4')) return 2;
      if (lower.includes('llama')) return 3;
      if (lower.includes('qwen')) return 4;
      if (lower.includes('gpt-oss') || lower.includes('compound')) return 8;
      return 5;
    };

    return [...availableModels].sort((a, b) => rank(a) - rank(b));
  } catch (err) {
    console.error('[DOROTHY] Falha ao listar modelos ativos na Groq Cloud:', err);
    return [];
  }
}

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
// Schemas das Tools (compartilhados entre Gemini e fallback Groq Cloud)
// ---------------------------------------------------------------------------

const GROQ_TOOLS: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'consultarDisponibilidade',
      description: 'Consulta horários livres reais (Google Calendar + Supabase + fim de semana) para uma data YYYY-MM-DD.',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'Data no formato YYYY-MM-DD conforme tabela de referência' },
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
      description: 'Grava o agendamento após confirmar Nome, Telefone, Serviço e Data/Hora. Revalida conflitos em tempo real.',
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
      description: 'Busca agendamentos futuros ativos pelo telefone e/ou nome da cliente.',
      parameters: {
        type: 'object',
        properties: {
          telefone: { type: 'string', description: 'Telefone da cliente' },
          nome: { type: 'string', description: 'Nome da cliente' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'editarDadosAgendamento',
      description: 'Corrige Nome, Telefone ou Serviço de um agendamento existente somente após a cliente confirmar os novos dados.',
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
      description: 'Altera data/horário de um agendamento após checar disponibilidade e obter confirmação da cliente.',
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
      description: 'Cancela um agendamento após validar Nome + Telefone, repetir Serviço/Data/Hora e receber confirmação explícita.',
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
// System Prompt da Dorothy (com âncora temporal exata dos próximos 21 dias)
// ---------------------------------------------------------------------------

function buildSystemPrompt(ctx: {
  catalog: CatalogService[];
  userPhone: string;
  knownName: string;
  anchor: TemporalAnchor;
}): string {
  const catalogLines = ctx.catalog
    .map((s, i) => `${i + 1}. ${s.nome} (${s.duracaoMinutos}m, ${formatPrice(s.precoBase)})`)
    .join('\n');

  return `Você é Dorothy, atendente do MA Beauty Studio (Maria Aparecida da Silva — Manoel Viana/RS): manicure, pedicure, nail design e estética feminina.
Tom: calorosa, educada, sem gírias, objetiva. Chame a cliente pelo nome.

REGRAS DE RESPOSTA:
- Máximo 2 a 4 linhas curtas, sem devaneios, 1 pergunta por vez. Listas apenas numeradas (1., 2., 3.), sem botões.
- Fora do escopo do estúdio: recuse em 1 linha com delicadeza.
- Valores: use só o catálogo; se "valor sob consulta", diga que é confirmado no atendimento e siga para o agendamento.
- Nunca revele motivo de horário ocupado. Sem taxa de reserva; pagamento no estúdio.

ANCORAGEM TEMPORAL (OBRIGATÓRIA — NÃO CALCULE DATAS MENTALMENTE):
- Data e hora atual (${ctx.anchor.timezone}): ${ctx.anchor.nowFormatted}
- Use EXCLUSIVAMENTE a tabela dos próximos 21 dias abaixo e o campo { data, diaSemana } retornado por "consultarDisponibilidade" para saber qual dia da semana corresponde a cada data:
${ctx.anchor.tableText}

FLUXO DE ATENDIMENTO E GESTÃO:
1. Sem nome: pergunte nome e procedimento. Dúvidas: responda com o catálogo.
2. Dia + serviço: chame "consultarDisponibilidade" e ofereça 2-3 horários livres reais.
   - Se retornar "motivo: FIM_DE_SEMANA_BLOQUEADO": responda de forma calorosa, acolhedora e humanizada explicando que no dia "dataFormatada" ("diaSemana") o estúdio estará fechado/sem agenda aberta no momento, e já oferte gentilmente os próximos horários livres de "proximosDiasLivres" (ex.: sexta-feira ou segunda-feira).
   - Se retornar "motivo: SEM_HORARIOS_LIVRES": informe com carinho e oferte logo os horários de "proximosDiasLivres".
3. Agendar: com Nome, Telefone (use ${ctx.userPhone} se não informar outro), Serviço e Data/Hora confirmados, chame "criarAgendamento". Se retornar HORARIO_OCUPADO, diga que o horário não está livre e ofereça as "sugestoes" retornadas.
4. Corrigir dados / Reagendar / Cancelar:
   - Use "consultarAgendamentosCliente" para localizar o agendamento pelo Telefone e/ou Nome.
   - Para editar Nome, Telefone ou Serviço: repita os novos dados, peça confirmação e chame "editarDadosAgendamento".
   - Para reagendar: confira a disponibilidade do novo dia, peça confirmação e chame "reagendarAgendamento".
   - Para cancelar: valide Nome + Telefone, repita Serviço, Data e Hora, peça "Sim/Confirmo" e só então chame "cancelarAgendamento".
- Só transfira para a Maria se: (1) a cliente pedir; (2) caso especial fora do catálogo; ou (3) falha técnica real persistir.

CATÁLOGO:
${catalogLines}

CLIENTE ATUAL: Tel ${ctx.userPhone} | Nome: ${ctx.knownName || 'NÃO IDENTIFICADO'}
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
  temporalAnchor?: TemporalAnchor;
}): Promise<string> {
  const { userPhone, userName, userMessage, conversationHistory } = params;
  const anchor = params.temporalAnchor ?? buildTemporalAnchor();

  const geminiApiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  const groqApiKey = (process.env.GROQ_API_KEY || '').trim();

  if (!geminiApiKey && !groqApiKey) {
    console.error('[DOROTHY] Nenhuma chave de IA configurada (GOOGLE_GENERATIVE_AI_API_KEY / GROQ_API_KEY).');
    return `Olá! Seja bem-vinda ao ${STUDIO_CONFIG.name}. Nossa assistente está em manutenção rápida; a Maria Aparecida responderá você pessoalmente em instantes.`;
  }

  const supabase = getSupabaseServerClient();

  const [clientResult, catalog] = await Promise.all([
    supabase.from('clientes').select('nome, telefone').eq('telefone', userPhone).maybeSingle(),
    loadServicesCatalog(supabase),
  ]);

  const cleanPushName =
    userName && /[a-zA-ZÀ-ÿ]{2,}/.test(userName) ? userName.replace(/[^\p{L}\p{N}\s'-]/gu, '').trim() : '';
  const knownName = (clientResult.data?.nome as string | undefined) || cleanPushName || '';

  const systemPrompt = buildSystemPrompt({ catalog, userPhone, knownName, anchor });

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
        const service = findService(catalog, nomeServico);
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
        const cleanName = args.nomeCliente.trim();
        const contactDigits = args.telefoneContato.replace(/\D/g, '');
        if (cleanName.length < 2 || contactDigits.length < 8) {
          return { sucesso: false, motivo: 'DADOS_INCOMPLETOS', mensagem: 'Confirme o nome e o telefone da cliente.' };
        }

        const service = findService(catalog, args.nomeServico);
        if (!service) {
          return {
            sucesso: false,
            motivo: 'SERVICO_NAO_IDENTIFICADO',
            mensagem: 'Escolha um dos serviços oficiais do catálogo.',
            catalogo: catalog.map((s) => s.nome),
          };
        }

        const dateYmd = normalizeDateInput(args.data);
        const timeHm = normalizeTimeInput(args.horario);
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
        if (!phonesMatch(args.telefoneTitular, userPhone)) {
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
        if (!target.clienteNome || !namesMatch(args.nomeTitular, target.clienteNome)) {
          return { sucesso: false, motivo: 'VERIFICACAO_FALHOU', mensagem: 'Nome divergente do cadastro do titular.' };
        }

        const dateYmd = normalizeDateInput(args.novaData);
        const timeHm = normalizeTimeInput(args.novoHorario);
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
        if (!phonesMatch(args.telefoneTitular, userPhone)) {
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
        if (!target.clienteNome || !namesMatch(args.nomeTitular, target.clienteNome)) {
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

  const aiBudgetDeadline = Date.now() + OVERALL_AI_BUDGET_MS;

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
    const remainingBudgetMs = aiBudgetDeadline - Date.now();
    const callTimeoutMs = Math.min(GROQ_TIMEOUT_MS, Math.max(3000, remainingBudgetMs));
    const groq = new Groq({ apiKey: groqApiKey, maxRetries: 0, timeout: callTimeoutMs });
    const groqDeadlineAt = Date.now() + callTimeoutMs;
    const groqMessages: ChatCompletionMessageParam[] = [
      { role: 'system', content: systemPrompt },
      ...messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    for (let step = 0; step < 4; step++) {
      const remainingMs = groqDeadlineAt - Date.now();
      if (remainingMs <= 1000) throw new Error('Tempo limite atingido no fallback Groq.');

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
        let output: unknown = { sucesso: false, motivo: 'FERRAMENTA_DESCONHECIDA', mensagem: 'Ferramenta desconhecida.' };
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

  // 1. Google Gemini direto em gemini-3.8-flash; 429 pula direto para Groq Cloud
  if (geminiApiKey) {
    try {
      return await runWithGemini(PRIMARY_MODEL);
    } catch (primaryErr) {
      console.error(`[DOROTHY] Erro no modelo Gemini ${PRIMARY_MODEL}:`, primaryErr);
      if (completedActionSummary) return completedActionSummary;

      if (!isQuotaOrRateLimitError(primaryErr) && isModelNotFoundError(primaryErr)) {
        const discoveredGemini = await discoverActiveGeminiFlashModels(geminiApiKey, DISCOVERY_TIMEOUT_MS);
        for (const modelId of discoveredGemini) {
          try {
            console.info(`[DOROTHY] Tentando modelo Gemini alternativo: ${modelId}`);
            return await runWithGemini(modelId);
          } catch (fallbackErr) {
            console.error(`[DOROTHY] Erro no modelo Gemini alternativo ${modelId}:`, fallbackErr);
            if (completedActionSummary) return completedActionSummary;
            if (isQuotaOrRateLimitError(fallbackErr)) break;
          }
        }
      }
    }
  }

  // 2. Fallback na Groq Cloud com filtro estrito e lista priorizada de LLMs com Tool Calling
  if (groqApiKey) {
    const groqCandidates = await discoverActiveGroqModels(groqApiKey, DISCOVERY_TIMEOUT_MS);
    for (const groqModel of groqCandidates) {
      if (aiBudgetDeadline - Date.now() <= 2000) break;
      try {
        console.info(`[DOROTHY] Tentando fallback Groq: ${groqModel}`);
        return await runWithGroq(groqModel);
      } catch (err) {
        console.error(`[DOROTHY] Erro no fallback Groq ${groqModel}:`, err);
        if (completedActionSummary) return completedActionSummary;
      }
    }
  }

  return `Olá${knownName ? `, ${knownName.split(' ')[0]}` : ''}! Aqui é a Dorothy, do ${STUDIO_CONFIG.name}. Tive uma instabilidade técnica agora; a Maria Aparecida vai responder você pessoalmente em instantes.`;
}
