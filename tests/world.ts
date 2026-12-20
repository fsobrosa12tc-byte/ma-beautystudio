import { vi } from 'vitest';
import { FakeDb } from './fake-supabase';

/** Segunda-feira, 21/12/2026, 09:00 em Brasília. */
export const NOW = new Date('2026-12-21T12:00:00.000Z');
export const at = (day: string, time: string) => new Date(`${day}T${time}:00-03:00`).toISOString();

interface CalendarEvent { id: string; start: { dateTime: string }; end: { dateTime: string }; summary?: string }
type ToolSet = Record<string, { execute: (args: unknown, options: unknown) => Promise<Record<string, unknown>> }>;
export interface AiCall { instructions: string; messages: Array<{ role: string; content: string }>; tools: ToolSet; providerOptions: unknown }

/** Estado dos serviços externos simulados, compartilhado pelos mocks de cada arquivo de teste. */
export const world = {
  db: new FakeDb(),
  events: [] as CalendarEvent[],
  calendarFails: null as null | 'list' | 'insert' | 'patch' | 'delete',
  calendarFailure: Object.assign(new Error('Google fora do ar'), { status: 503 }),
  sent: [] as Array<{ number: string; text: string }>,
  whatsappState: 'open',
  sendFails: false,
  aiCalls: [] as AiCall[],
  /** Roteiro do Gemini no teste. Por padrão falha, acionando a Groq. */
  gemini: (async () => { throw new Error('Gemini indisponível'); }) as (call: AiCall) => Promise<string>,
  groqReplies: [] as Array<string | number>,
  groqPrompts: [] as string[],
};

export function resetWorld() {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  world.db = new FakeDb();
  world.events = [];
  world.calendarFails = null;
  world.sent = [];
  world.whatsappState = 'open';
  world.sendFails = false;
  world.aiCalls = [];
  world.gemini = async () => { throw new Error('Gemini indisponível'); };
  world.groqReplies = [];
  world.groqPrompts = [];
  // Limpa catálogo e bloqueio do Gemini guardados entre chamadas.
  const caches = (globalThis as unknown as { __dorothyModelCaches?: Record<string, unknown> }).__dorothyModelCaches ?? {};
  for (const key of Object.keys(caches)) delete caches[key];

  const services: Array<[string, string, number, boolean]> = [
    ['Banho de Gel', 'banho-de-gel', 90, true],
    ['Blindagem de Unhas', 'blindagem', 75, false],
    ['Alongamento Molde F1 e Soft Gel', 'alongamento-f1-softgel', 120, true],
  ];
  for (const [nome, slug, duracao_minutos, elegivel_manutencao] of services) {
    world.db.insert('servicos', { id: slug, nome, slug, duracao_minutos, elegivel_manutencao, preco_base: null });
  }
  world.db.insert('configuracoes_estudio', {
    id: 1, liberar_sabado: false, liberar_domingo: false, horario_inicio: '08:30', horario_fim: '19:00', intervalo_minutos: 30,
  });
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.spyOn(console, 'error').mockImplementation(() => {});
}

export function addBooking(params: { telefone: string; nome: string; start: string; servico?: string; minutes?: number; extra?: object }) {
  const cliente =
    world.db.tables.clientes.find((c) => c.telefone === params.telefone) ??
    world.db.insert('clientes', { telefone: params.telefone, nome: params.nome });
  const end = new Date(new Date(params.start).getTime() + (params.minutes ?? 90) * 60_000).toISOString();
  const eventId = `evt-${world.events.length + 1}`;
  world.events.push({ id: eventId, start: { dateTime: params.start }, end: { dateTime: end } });
  return world.db.insert('agendamentos', {
    cliente_id: cliente.id, servico_id: params.servico ?? 'banho-de-gel', google_event_id: eventId,
    data_hora_inicio: params.start, data_hora_fim: end, ...params.extra,
  });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/instance/connectionState/')) return json({ instance: { state: world.whatsappState } });
  if (url.includes('/message/sendText/')) {
    if (world.sendFails) return json({ error: 'Connection Closed' }, 500);
    world.sent.push({ number: body.number, text: body.text });
    const jid = body.number.replace(/^55(\d{2})9(\d{8})$/, '55$1$2');
    return json({ key: { remoteJid: `${jid}@s.whatsapp.net` } });
  }
  if (url.includes('api.groq.com') && url.endsWith('/models')) return json({ data: [] });
  if (url.includes('api.groq.com')) {
    world.groqPrompts.push(body.messages[0].content);
    const reply = world.groqReplies.shift() ?? 500;
    if (typeof reply === 'number') return json({ error: { code: 'erro', failed_generation: 'conversa' } }, reply);
    return json({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] });
  }
  throw new Error(`Chamada externa não simulada: ${url.split('?')[0]}`);
}

function guard(operation: NonNullable<typeof world.calendarFails>) {
  if (world.calendarFails === operation) throw world.calendarFailure;
}

export const googleMock = {
  google: {
    auth: { JWT: class {} },
    calendar: () => ({
      events: {
        list: async () => { guard('list'); return { data: { items: structuredClone(world.events) } }; },
        insert: async ({ requestBody }: { requestBody: Omit<CalendarEvent, 'id'> }) => {
          guard('insert');
          const id = `evt-${world.events.length + 1}`;
          world.events.push({ ...requestBody, id });
          return { data: { id } };
        },
        patch: async ({ eventId, requestBody }: { eventId: string; requestBody: object }) => {
          guard('patch');
          Object.assign(world.events.find((e) => e.id === eventId)!, requestBody);
          return { data: {} };
        },
        delete: async ({ eventId }: { eventId: string }) => {
          guard('delete');
          world.events = world.events.filter((e) => e.id !== eventId);
          return { data: {} };
        },
      },
    }),
  },
};

export const supabaseMock = { getSupabaseServerClient: () => world.db };

export async function aiMock(importOriginal: () => Promise<object>) {
  return {
    ...(await importOriginal()),
    generateText: async (call: AiCall) => {
      world.aiCalls.push(call);
      return { text: await world.gemini(call) };
    },
  };
}
