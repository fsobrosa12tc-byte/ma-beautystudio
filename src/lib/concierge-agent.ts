import { createGoogle } from '@ai-sdk/google';
import { generateText, isStepCount, tool } from 'ai';
import { z } from 'zod';
import { findNextOpenDaysList, getAvailableSlots } from './google-calendar';
import { OFFICIAL_SERVICES, STUDIO_CONFIG } from './constants';
import { buildTemporalAnchor, getStudioDateParts, type TemporalAnchor } from './date-anchor';
import {
  claimsUnexecutedAction,
  executeDorothyActionIfPresent,
  expandMenuReply,
  isWithinDaysAhead,
  loadLiveAgendaSnapshot,
  MAX_DAYS_AHEAD,
  normalizeDateInput,
  performCancel,
  performCreate,
  performUpdate,
  stripDorothyActionTags,
  WEB_MANAGE_REPLY,
  type ActiveAppointmentSummary,
  type ClientIdentity,
  type LiveAgendaSnapshot,
  type OperationContext,
  type OperationResult,
} from './dorothy-actions';
import { logError } from './log-safe';
import { findCatalogService, normalizeText, type CatalogServiceItem } from './services-catalog';
import { getSupabaseServerClient } from './supabase';

// Primário: Google Gemini com ferramentas. Reserva: Groq Cloud sem ferramentas (tag [[ACTION]]).
const PRIMARY_MODEL = 'gemini-3.8-flash';
const GEMINI_MAX_STEPS = 3; // Limite estrito para evitar estouro de RPM (429) no plano gratuito
const GEMINI_TIMEOUT_MS = 8_000; // atendimentos bem-sucedidos levam cerca de 5 s
const GEMINI_OVERLOAD_PAUSE_MS = 2 * 60 * 1000;
const GEMINI_MAX_OUTPUT_TOKENS = 2_000; // o raciocínio do modelo também conta neste limite

const GROQ_EXCLUDED_REGEX = /allam-|orpheus|whisper|prompt-guard|safeguard/i;
const GROQ_DEFAULT_FALLBACK_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const GROQ_MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const GROQ_CALL_TIMEOUT_MS = 8_000;
const DISCOVERY_TIMEOUT_MS = 2_000;
// Os modelos de raciocínio gastam tokens antes de escrever: com 350 a resposta chegava vazia.
const GROQ_MAX_TOKENS = 1_200;

/** Depois disto nenhum modelo novo é chamado, para a função terminar antes dos 60 s da Vercel. */
const TURN_BUDGET_MS = 32_000;
const MAX_HISTORY_MESSAGES = 12;
const TEMPERATURE = 0.2;
const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';
const SERVICES_CACHE_TTL_MS = 5 * 60 * 1000;

interface ChatTurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface DorothyModelCaches {
  services?: { at: number; items: CatalogServiceItem[] };
  groqModels?: { at: number; models: string[] };
  geminiBlockedUntil?: number;
}

const globalForDorothy = globalThis as unknown as { __dorothyModelCaches?: DorothyModelCaches };
const modelCaches = (globalForDorothy.__dorothyModelCaches ??= {});

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

/** O WhatsApp usa *negrito* com um asterisco só; o chat do site mostra texto puro. */
function formatBold(text: string, identity: ClientIdentity): string {
  const whatsapp = text.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
  return identity.verified ? whatsapp : whatsapp.replace(/\*([^*\n]+)\*/g, '$1');
}

function cleanAssistantReply(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<function=[^>]*>[\s\S]*?<\/function>/gi, '')
    .trim();
}

function formatPrice(price: number | null): string {
  if (price === null || price === undefined || Number.isNaN(Number(price))) return 'valor sob consulta';
  return Number(price).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

async function loadServicesCatalog(
  supabase: ReturnType<typeof getSupabaseServerClient>
): Promise<CatalogServiceItem[]> {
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
      const items: CatalogServiceItem[] = data.map((s) => ({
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
    logError('[DOROTHY] Falha ao carregar catálogo:', err);
  }
  return OFFICIAL_SERVICES.map((s) => ({
    nome: s.title,
    slug: s.slug,
    duracaoMinutos: s.durationMinutes,
    precoBase: null,
    elegivelManutencao: s.maintenanceEligible,
  }));
}

function rankGroqConversationalModel(id: string): number {
  const lower = id.toLowerCase();
  if (lower.includes('gpt-oss')) return 0;
  if (lower.includes('qwen')) return 1;
  if (lower.includes('llama')) return 2;
  return 3;
}

/**
 * Último recurso quando os modelos padrão saem do ar: lista os modelos de conversa ativos na conta
 * (cache de 10 minutos), excluindo os de áudio e de moderação.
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
      console.error('[DOROTHY GROQ ERROR]', `GET /openai/v1/models HTTP ${res.status}`);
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
    return sorted;
  } catch (error) {
    logError('[DOROTHY GROQ ERROR]', error);
    return [...GROQ_DEFAULT_FALLBACK_MODELS];
  }
}

async function callGroq(apiKey: string, model: string, messages: Array<{ role: string; content: string }>): Promise<string> {
  const reasoning = model.includes('gpt-oss')
    ? { reasoning_effort: 'low', include_reasoning: false }
    : model.includes('qwen')
      ? { reasoning_effort: 'none' }
      : {};

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages,
      temperature: TEMPERATURE,
      max_completion_tokens: GROQ_MAX_TOKENS,
      ...reasoning,
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(GROQ_CALL_TIMEOUT_MS),
  });

  if (!res.ok) {
    // Só código e tipo do erro: `failed_generation` traria trechos da conversa para o log.
    const json = (await res.json().catch(() => null)) as { error?: { code?: string; type?: string } } | null;
    throw new Error(`Groq HTTP ${res.status} (${model}) ${json?.error?.code || json?.error?.type || ''}`.trim());
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  };
  const text = cleanAssistantReply(json.choices?.[0]?.message?.content || '');
  if (!text) throw new Error(`Resposta vazia (${model}, ${json.choices?.[0]?.finish_reason || 'sem motivo'})`);
  return text;
}

/** Tempo sem chamar o Gemini após 429: curto para limite por minuto, longo para cota diária. */
function geminiCooldownMs(error: unknown): number {
  const err = error as { name?: string; statusCode?: number; message?: string; responseBody?: string };
  // Sobrecarregado ou lento: as próximas mensagens vão direto para a Groq, sem repetir a espera.
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || (err?.statusCode ?? 0) >= 500) {
    return GEMINI_OVERLOAD_PAUSE_MS;
  }
  const text = `${err?.message || ''} ${err?.responseBody || ''}`;
  if (err?.statusCode !== 429 && !/quota|rate.?limit|RESOURCE_EXHAUSTED/i.test(text)) return 0;
  return /per ?day/i.test(text) ? 30 * 60 * 1000 : 30 * 1000;
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

interface PromptContext {
  catalog: CatalogServiceItem[];
  identity: ClientIdentity;
  knownName: string;
  isFirstContact: boolean;
  anchor: TemporalAnchor;
  liveAgenda: LiveAgendaSnapshot;
}

function buildPrompt(ctx: PromptContext, mode: 'tools' | 'tags'): string {
  const { identity, liveAgenda, anchor } = ctx;
  const catalogLines = ctx.catalog
    .map((s, i) => `${i + 1}. ${s.nome} (${s.duracaoMinutos}m, ${formatPrice(s.precoBase)})`)
    .join('\n');
  const firstName = ctx.knownName.split(' ')[0];
  const saudacao =
    ctx.isFirstContact || !ctx.knownName
      ? 'Primeiro contato: apresente-se como Dorothy e peça o nome completo da cliente.'
      : `Cliente identificada (${ctx.knownName}): chame-a pelo primeiro nome (${firstName}), sem repetir apresentações.`;

  const canal = identity.verified
    ? `- Se houver agendamento em ATIVOS e a cliente perguntar, informe-o. Para alterar ou cancelar, use sempre o id de ATIVOS e nunca crie outro no lugar. Se houver mais de um, pergunte qual.
- Nunca fale de agendamentos de outras pessoas.`
    : `- CANAL SITE: o telefone digitado não é comprovado. Aqui você só tira dúvidas e cria agendamentos NOVOS; peça nome completo e WhatsApp com DDD antes de concluir.
- Para consultar, remarcar ou cancelar, responda: "${WEB_MANAGE_REPLY}" Nunca diga se um telefone ou nome tem ou não cadastro ou horário.`;

  const acoes =
    mode === 'tools'
      ? '- Só após o "Sim", chame a ferramenta. Nunca diga que agendou, alterou ou cancelou sem a ferramenta ter sido executada. Para datas fora da lista, chame "consultarDisponibilidade".'
      : `- Só após o "Sim", escreva na última linha a tag da ação (o sistema grava e responde por você). Sem a tag, NADA é gravado: nunca diga que agendou, alterou ou cancelou sem ela.
  CREATE: [[ACTION:{"type":"CREATE","clientName":"Nome completo","phone":"${identity.phone || 'TELEFONE_COM_DDD'}","service":"Serviço","date":"YYYY-MM-DD","time":"HH:mm"}]]${
    identity.verified
      ? `
  UPDATE (só os campos que mudam): [[ACTION:{"type":"UPDATE","bookingId":"UUID","date":"YYYY-MM-DD","time":"HH:mm","service":"Serviço"}]]
  CANCEL: [[ACTION:{"type":"CANCEL","bookingId":"UUID"}]]`
      : ''
  }
- Para datas fora das listas abaixo, peça o dia no formato DD/MM para consultar.`;

  return `Você é Dorothy, concierge do ${STUDIO_CONFIG.name} (${STUDIO_CONFIG.owner} — ${STUDIO_CONFIG.city}/RS), manicure/pedicure/nail design.
- ${saudacao}
- Responda em 2 a 4 linhas, 1 pergunta por vez, opções em listas numeradas (1., 2., 3.). Valores "sob consulta" são confirmados no estúdio, sem taxa de reserva. Nunca mencione detalhes técnicos.
- AGENDA REAL: nunca ofereça horário fora das listas abaixo nem revele motivos pessoais. Se FECHADO ou LOTADO, ofereça os próximos livres. Agendamos até ${MAX_DAYS_AHEAD} dias à frente.
${canal}
- CONFIRMAÇÃO: antes de gravar, alterar ou cancelar, mostre o resumo (Nome, Serviço, Dia/Data DD/MM/AAAA e Horário) e peça "Sim".
${acoes}

AGORA (${anchor.timezone}): ${anchor.nowFormatted} (${anchor.todayIso})
LIVRES (PRÓXIMOS 7 DIAS):
${liveAgenda.availabilityText}${liveAgenda.requestedDateLine ? `\n${liveAgenda.requestedDateLine}` : ''}
ATIVOS:
${liveAgenda.activeBookingsText}
CATÁLOGO:
${catalogLines}
CLIENTE: ${identity.phone || 'telefone não informado'} | ${ctx.knownName || 'nome não informado'}`;
}

// ---------------------------------------------------------------------------
// Agente
// ---------------------------------------------------------------------------

/** Junta o que foi realmente gravado no turno em uma resposta; null se nada foi gravado. */
function replyFromResults(results: OperationResult[]): string | null {
  const done = results.filter((r) => r.ok);
  if (done.length === 0) return null;
  const last = results[results.length - 1];
  return [...new Set([...done.map((r) => r.reply), ...(last.ok ? [] : [last.reply])])].join('\n\n');
}

/** Resposta "1 - Confirmar Presença" ao lembrete: registrada sem depender da IA. */
async function confirmPresence(
  supabase: ReturnType<typeof getSupabaseServerClient>,
  booking: ActiveAppointmentSummary
): Promise<string> {
  const { data } = await supabase.from('agendamentos').select('observacoes').eq('id', booking.id).maybeSingle();
  const observacoes = (data?.observacoes as string | null) || '';
  if (!/Presença confirmada/.test(observacoes)) {
    const nota = `Presença confirmada pela cliente em ${getStudioDateParts(new Date(), TIMEZONE).brDate}`;
    const { error } = await supabase
      .from('agendamentos')
      .update({ observacoes: [observacoes, nota].filter(Boolean).join(' | ') })
      .eq('id', booking.id);
    if (error) logError('[DOROTHY] Falha ao registrar presença:', error);
  }
  const nome = booking.clienteNome.split(' ')[0];
  return `Presença confirmada${nome ? `, ${nome}` : ''}! ✨ Te esperamos ${booking.diaSemana}, ${booking.dataBr}, às ${booking.horario} para ${booking.servicoNome}.\n📍 ${STUDIO_CONFIG.address}`;
}

export async function processConciergeMessage(params: {
  identity: ClientIdentity;
  userName?: string;
  userMessage: string;
  conversationHistory: ChatTurnMessage[];
  temporalAnchor?: TemporalAnchor;
  allowBooking?: () => Promise<boolean>;
  /** Início da requisição, quando já houve espera antes da IA (fila, transcrição de áudio). */
  startedAt?: number;
}): Promise<string> {
  const startedAt = params.startedAt ?? Date.now();
  const { identity, conversationHistory } = params;
  const anchor = params.temporalAnchor ?? buildTemporalAnchor();
  const geminiApiKey = (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  const groqApiKey = (process.env.GROQ_API_KEY || '').trim();

  const lastAssistant = [...conversationHistory].reverse().find((m) => m.role === 'assistant')?.content;
  const userMessage = expandMenuReply(params.userMessage, lastAssistant).slice(0, 2_000);

  const supabase = getSupabaseServerClient();
  const catalog = await loadServicesCatalog(supabase);
  const recentTexts = [userMessage, ...conversationHistory.slice(-4).reverse().map((m) => m.content)];
  const detectedService = recentTexts.map((t) => findCatalogService(catalog, t)).find(Boolean);

  const liveAgenda = await loadLiveAgendaSnapshot(
    supabase,
    anchor,
    identity,
    userMessage,
    detectedService?.duracaoMinutos ?? 60
  );

  if (identity.verified && normalizeText(userMessage) === 'confirmar presenca' && liveAgenda.activeBookings.length > 0) {
    return confirmPresence(supabase, liveAgenda.activeBookings[0]);
  }

  const informedName = (params.userName || '').replace(/[^\p{L}\s'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const promptContext: PromptContext = {
    catalog,
    identity,
    knownName: liveAgenda.clienteNome || (informedName.length >= 2 ? informedName : ''),
    isFirstContact: conversationHistory.length === 0,
    anchor,
    liveAgenda,
  };
  const messages: ChatTurnMessage[] = [
    ...conversationHistory.slice(-MAX_HISTORY_MESSAGES),
    { role: 'user', content: userMessage },
  ];

  const operations: OperationContext = {
    supabase,
    identity,
    catalog,
    todayIso: anchor.todayIso,
    allowBooking: params.allowBooking,
  };

  // Toda gravação feita por ferramenta passa por aqui. O tempo limite da IA não interrompe uma
  // gravação em andamento: antes de responder, o turno espera o resultado real.
  const results: OperationResult[] = [];
  const writes = new Map<string, Promise<OperationResult>>();
  const runWrite = (name: string, args: unknown, operation: () => Promise<OperationResult>) => {
    const key = `${name}:${JSON.stringify(args)}`;
    let pending = writes.get(key);
    if (!pending) {
      pending = operation()
        .catch((error: unknown): OperationResult => {
          logError(`[DOROTHY] Falha em ${name}:`, error);
          return {
            ok: false,
            motivo: 'ERRO_INTERNO',
            reply: 'Não consegui gravar na agenda agora, então nada foi mudado. Pode tentar de novo em alguns minutinhos?',
          };
        })
        .then((result) => {
          results.push(result);
          return result;
        });
      writes.set(key, pending);
    }
    return pending.then((r) => ({ sucesso: r.ok, motivo: r.motivo, mensagem: r.reply }));
  };

  const CONFIRMATION_NEEDED = {
    sucesso: false,
    motivo: 'CONFIRMACAO_NECESSARIA',
    mensagem: 'Mostre o resumo (serviço, data e hora) e peça o "Sim" da cliente antes.',
  };

  const consultarDisponibilidade = tool({
    description: 'Consulta horários livres reais para uma data.',
    inputSchema: z.object({
      data: z.string().describe('Data desejada no formato YYYY-MM-DD'),
      nomeServico: z.string().optional().describe('Nome do serviço desejado'),
    }),
    execute: async ({ data, nomeServico }) => {
      const dateYmd = normalizeDateInput(data);
      if (!dateYmd || !isWithinDaysAhead(dateYmd, anchor.todayIso)) {
        return { sucesso: false, mensagem: `Data inválida ou fora da janela de hoje até ${MAX_DAYS_AHEAD} dias à frente.` };
      }
      const duration = findCatalogService(catalog, nomeServico)?.duracaoMinutos ?? 60;
      const avail = await getAvailableSlots(dateYmd, duration);
      if (!avail.success) return { sucesso: false, mensagem: 'A agenda não respondeu agora. Não ofereça horários.' };

      const horariosLivres = avail.slots.map((s) => s.formattedTime);
      return {
        sucesso: true,
        data: avail.data,
        diaSemana: avail.diaSemana,
        situacao: avail.blockedDay ? 'FECHADO' : horariosLivres.length === 0 ? 'LOTADO' : 'LIVRE',
        horariosLivres,
        proximosDiasLivres:
          horariosLivres.length === 0 ? await findNextOpenDaysList(dateYmd, duration, 2).catch(() => []) : [],
      };
    },
  });

  const criarAgendamento = tool({
    description: 'Grava um agendamento NOVO depois que a cliente confirmou o resumo.',
    inputSchema: z.object({
      nomeCliente: z.string().describe('Nome completo da cliente'),
      telefoneContato: z.string().optional().describe('WhatsApp com DDD informado pela cliente'),
      nomeServico: z.string().describe('Nome de um dos serviços do catálogo'),
      data: z.string().describe('Data YYYY-MM-DD'),
      horario: z.string().describe('Horário HH:mm'),
      observacoes: z.string().optional().describe('Observações da cliente'),
      confirmacaoExplicita: z.boolean().describe('True somente após a cliente confirmar o resumo'),
    }),
    execute: async (args) =>
      args.confirmacaoExplicita
        ? runWrite('criar', args, () =>
            performCreate(operations, {
              clientName: args.nomeCliente,
              phone: args.telefoneContato,
              service: args.nomeServico,
              date: args.data,
              time: args.horario,
              notes: args.observacoes,
            })
          )
        : CONFIRMATION_NEEDED,
  });

  const alterarAgendamento = tool({
    description: 'Muda data, horário, serviço ou nome de um agendamento da cliente depois da confirmação.',
    inputSchema: z.object({
      agendamentoId: z.string().describe('id do agendamento em ATIVOS'),
      novaData: z.string().optional().describe('Nova data YYYY-MM-DD'),
      novoHorario: z.string().optional().describe('Novo horário HH:mm'),
      novoServicoNome: z.string().optional().describe('Novo serviço do catálogo'),
      novoNomeCliente: z.string().optional().describe('Nome corrigido'),
      confirmacaoExplicita: z.boolean().describe('True somente após a cliente confirmar a mudança'),
    }),
    execute: async (args) =>
      args.confirmacaoExplicita
        ? runWrite('alterar', args, () =>
            performUpdate(operations, {
              bookingId: args.agendamentoId,
              clientName: args.novoNomeCliente,
              service: args.novoServicoNome,
              date: args.novaData,
              time: args.novoHorario,
            })
          )
        : CONFIRMATION_NEEDED,
  });

  const cancelarAgendamento = tool({
    description: 'Cancela um agendamento da cliente depois da confirmação.',
    inputSchema: z.object({
      agendamentoId: z.string().describe('id do agendamento em ATIVOS'),
      confirmacaoExplicita: z.boolean().describe('True somente após a cliente confirmar o cancelamento'),
      motivo: z.string().optional().describe('Motivo do cancelamento'),
    }),
    execute: async (args) =>
      args.confirmacaoExplicita
        ? runWrite('cancelar', args, () =>
            performCancel(operations, { bookingId: args.agendamentoId, reason: args.motivo })
          )
        : CONFIRMATION_NEEDED,
  });

  let sawFalseClaim = false;
  /** Executa a tag, se houver, e recusa textos que afirmam uma gravação que não aconteceu. */
  const finalizeText = async (raw: string): Promise<string> => {
    const operation = await executeDorothyActionIfPresent(operations, raw);
    if (operation) return operation.reply;
    const text = formatBold(stripDorothyActionTags(raw), identity);
    if (!text) throw new Error('Resposta sem texto.');
    if (claimsUnexecutedAction(text, liveAgenda.activeBookings)) {
      sawFalseClaim = true;
      throw new Error('A IA afirmou uma gravação que não aconteceu; resposta descartada.');
    }
    return text;
  };

  // 1. Google Gemini com ferramentas
  if (geminiApiKey && (modelCaches.geminiBlockedUntil ?? 0) <= Date.now()) {
    try {
      const result = await generateText({
        model: createGoogle({ apiKey: geminiApiKey })(PRIMARY_MODEL),
        instructions: buildPrompt(promptContext, 'tools'),
        messages,
        // No site só existem consulta e criação: não há ferramenta que leia ou altere cadastros.
        tools: identity.verified
          ? { consultarDisponibilidade, criarAgendamento, alterarAgendamento, cancelarAgendamento }
          : { consultarDisponibilidade, criarAgendamento },
        stopWhen: isStepCount(GEMINI_MAX_STEPS),
        maxRetries: 0,
        temperature: TEMPERATURE,
        maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
        abortSignal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        // `low` é o menor nível que o gemini-3.8-flash aceita; `minimal` devolve erro 400.
        providerOptions: { google: { thinkingConfig: { thinkingLevel: 'low' } } },
      });
      return replyFromResults(results) ?? (await finalizeText(cleanAssistantReply(result.text)));
    } catch (error) {
      logError(`[DOROTHY] ${PRIMARY_MODEL} não respondeu, acionando Groq:`, error);
      await Promise.allSettled(writes.values());
      const gravado = replyFromResults(results);
      if (gravado) return gravado;
      if (results.length > 0) return results[results.length - 1].reply;

      const cooldown = geminiCooldownMs(error);
      if (cooldown) modelCaches.geminiBlockedUntil = Date.now() + cooldown;
    }
  }

  // 2. Reserva na Groq, sem ferramentas
  if (groqApiKey) {
    const groqMessages = [{ role: 'system', content: buildPrompt(promptContext, 'tags') }, ...messages];
    const tried = new Set<string>();
    const tryModels = async (models: string[]): Promise<string | null> => {
      for (const model of models) {
        if (tried.has(model) || Date.now() - startedAt > TURN_BUDGET_MS) continue;
        tried.add(model);
        try {
          return await finalizeText(await callGroq(groqApiKey, model, groqMessages));
        } catch (error) {
          logError(`[DOROTHY GROQ ERROR] [${model}]`, error);
        }
      }
      return null;
    };
    const reply =
      (await tryModels(GROQ_DEFAULT_FALLBACK_MODELS)) ?? (await tryModels(await discoverActiveGroqModels(groqApiKey)));
    if (reply) return reply;
  }

  // 3. Nenhuma IA respondeu: mensagem honesta, sem prometer o que não foi feito
  if (sawFalseClaim) {
    return 'Ainda não gravei nada na agenda. Para eu registrar certinho, me confirma em uma mensagem: nome completo, procedimento, dia e horário? 💕';
  }
  return buildContingencyReply(identity);
}

export function buildContingencyReply(identity: ClientIdentity): string {
  return identity.verified
    ? 'Estou com uma instabilidade e não consegui consultar a agenda agora. 🙏 Sua mensagem ficou aqui na conversa e a Maria Aparecida pode responder por este mesmo número. Se preferir, me chame de novo em alguns minutinhos.'
    : `Estou com uma instabilidade e não consegui consultar a agenda agora. 🙏 Pode tentar de novo em alguns minutinhos ou falar pelo WhatsApp: https://wa.me/${STUDIO_CONFIG.whatsappNumber}`;
}
