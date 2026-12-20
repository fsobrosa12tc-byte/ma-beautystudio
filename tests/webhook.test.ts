import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendMaintenanceInvites, sendReviewRequests, sendTomorrowReminders } from '@/lib/daily-routines';
import { getEvolutionWebhookSecret } from '@/lib/request-auth';
import { addBooking, at, resetWorld, world } from './world';

vi.mock('googleapis', async () => (await import('./world')).googleMock);
vi.mock('@/lib/supabase', async () => (await import('./world')).supabaseMock);
vi.mock('ai', async (original) => (await import('./world')).aiMock(original as never));

const { POST } = await import('@/app/api/webhooks/evolution/route');
const { GET: dailyReport } = await import('@/app/api/cron/daily-report/route');

const ANA = '555580001234'; // JID sem o 9º dígito, como o WhatsApp entrega
const ANA_DB = '5555980001234';
const JID = `${ANA}@s.whatsapp.net`;
let id = 0;

const receive = (text: string, options: { key?: object; secret?: string | null; messageId?: string } = {}) => {
  const secret = options.secret === undefined ? getEvolutionWebhookSecret() : options.secret;
  return POST(
    new NextRequest(`https://studio.test/api/webhooks/evolution${secret ? `?secret=${secret}` : ''}`, {
      method: 'POST',
      body: JSON.stringify({
        event: 'messages.upsert',
        instance: 'instancia-teste',
        data: {
          key: { id: options.messageId ?? `m${++id}`, fromMe: false, remoteJid: JID, ...options.key },
          pushName: 'Ana',
          message: { conversation: text },
        },
      }),
    })
  );
};

beforeEach(resetWorld);

describe('webhook do WhatsApp', () => {
  it('só aceita chamadas com o segredo', async () => {
    expect((await receive('oi', { secret: null })).status).toBe(401);
    expect((await receive('oi', { secret: 'errado' })).status).toBe(401);
    expect(world.sent).toHaveLength(0);
  });

  it('a cliente vê só os próprios horários e cancela o certo', async () => {
    const other = addBooking({ telefone: '5551980001234', nome: 'Outra', start: at('2026-12-22', '09:00') });
    const mine = addBooking({ telefone: ANA_DB, nome: 'Ana Souza', start: at('2026-12-22', '14:00') });
    world.gemini = async ({ tools }) => {
      await tools.cancelarAgendamento.execute({ agendamentoId: mine.id, confirmacaoExplicita: true }, {});
      return '';
    };
    await receive('Sim, pode cancelar');
    expect(world.aiCalls[0].instructions).toContain(String(mine.id));
    expect(world.aiCalls[0].instructions).not.toContain(String(other.id));
    expect(mine.status).toBe('cancelado');
    expect(other.status).toBe('confirmado');
    expect(world.sent[0].text).toContain('22/12/2026 às 14:00');
  });

  it('com dois horários e id desconhecido, pergunta em vez de escolher', async () => {
    addBooking({ telefone: ANA_DB, nome: 'Ana', start: at('2026-12-22', '14:00') });
    addBooking({ telefone: ANA_DB, nome: 'Ana', start: at('2026-12-23', '10:00') });
    world.groqReplies = ['Ok [[ACTION:{"type":"CANCEL","bookingId":"inventado"}]]'];
    await receive('cancela meu horário');
    expect(world.db.tables.agendamentos.map((a) => a.status)).toEqual(['confirmado', 'confirmado']);
    expect(world.sent[0].text).toMatch(/mais de um horário[\s\S]*1\.[\s\S]*2\./);
  });

  it('remarcar só o dia mantém o horário', async () => {
    const booking = addBooking({
      telefone: ANA_DB,
      nome: 'Ana',
      start: at('2026-12-22', '14:00'),
      extra: { lembrete_24h_enviado: true },
    });
    world.groqReplies = [`[[ACTION:{"type":"UPDATE","bookingId":"${booking.id}","date":"2026-12-23"}]]`];
    await receive('Sim');
    expect(booking.data_hora_inicio).toBe(at('2026-12-23', '14:00'));
    expect(booking.lembrete_24h_enviado).toBe(false);
    expect(world.events[0].start.dateTime).toBe(at('2026-12-23', '14:00'));
  });

  it('a mesma mensagem entregue duas vezes é respondida uma só', async () => {
    world.gemini = async () => 'Oi, Ana!';
    await Promise.all([receive('oi', { messageId: 'igual' }), receive('oi', { messageId: 'igual' })]);
    expect(world.sent).toHaveLength(1);
  });

  it('mensagens seguidas da mesma cliente entram em fila e guardam o histórico', async () => {
    world.gemini = async ({ messages }) => `resposta ${messages.length}`;
    await Promise.all([receive('primeira'), receive('segunda')]);
    expect(world.sent.map((s) => s.text)).toEqual(['resposta 1', 'resposta 3']);
    expect(world.db.tables.chat_sessions.some((s) => String(s.telefone).startsWith('lock:'))).toBe(false);
  });

  it('reconhece remetente @lid pelo telefone alternativo e ignora grupos', async () => {
    world.gemini = async () => 'Oi!';
    await receive('oi', { key: { remoteJid: '123@lid', remoteJidAlt: JID } });
    await receive('oi', { key: { remoteJid: '123@g.us', senderPn: JID } });
    expect(world.sent.map((s) => s.number)).toEqual([ANA]);
  });

  it('resposta da Cida pausa a Dorothy, mas o eco da própria Dorothy não', async () => {
    world.gemini = async () => 'Oi, Ana!';
    await receive('oi');
    await receive('Oi, Ana!', { key: { fromMe: true } });
    await receive('tudo bem?');
    expect(world.sent).toHaveLength(2);
    await receive('Aqui é a Cida, já te respondo', { key: { fromMe: true } });
    await receive('ok');
    expect(world.sent).toHaveLength(2);
  });

  it('com o Gemini lento, a próxima mensagem vai direto para a Groq, e o negrito sai no formato do WhatsApp', async () => {
    world.gemini = async () => {
      throw new DOMException('demorou', 'TimeoutError');
    };
    world.groqReplies = ['Temos **25/12/2026** livre.', 'Qual serviço?'];
    await receive('Vai trabalhar dia 25/12?');
    await receive('?');
    expect(world.aiCalls).toHaveLength(1);
    expect(world.sent.map((s) => s.text)).toEqual(['Temos *25/12/2026* livre.', 'Qual serviço?']);
    vi.setSystemTime(Date.now() + 3 * 60_000);
    world.gemini = async () => 'Voltei!';
    await receive('oi');
    expect(world.aiCalls).toHaveLength(2);
  });

  it('sem nenhuma IA, a cliente recebe um aviso honesto', async () => {
    const res = await receive('quero marcar');
    expect(res.status).toBe(200);
    expect(world.sent[0].text).toContain('instabilidade');
    expect(world.sent[0].text).not.toMatch(/já recebeu|confirmad/);
  });

  it('se a IA trava depois de gravar, a resposta confirma o que foi gravado', async () => {
    world.gemini = async ({ tools }) => {
      void tools.criarAgendamento.execute(
        {
          nomeCliente: 'Ana Souza',
          nomeServico: 'Blindagem',
          data: '2026-12-22',
          horario: '10:00',
          confirmacaoExplicita: true,
        },
        {}
      );
      throw new Error('tempo esgotado');
    };
    await receive('Sim');
    expect(world.db.tables.agendamentos).toHaveLength(1);
    expect(world.sent[0].text).toContain('Agendamento confirmado');
  });

  it('descadastro: para convites e avaliações, sem usar IA e sem tirar lembretes', async () => {
    const past = { start: at('2026-12-20', '10:00'), extra: { status: 'concluido' } };
    const booking = addBooking({ telefone: ANA_DB, nome: 'Ana', ...past });
    const invite = addBooking({
      telefone: ANA_DB,
      nome: 'Ana',
      start: at('2026-12-01', '10:00'),
      extra: { status: 'concluido', avaliacao_enviada: true },
    });
    await receive('Não quero mais receber convites, obrigada');
    await receive('oi'); // a marca sobrevive às mensagens seguintes
    const before = world.sent.length;
    await sendReviewRequests(world.db as never);
    invite.data_hora_inicio = at('2026-12-21', '08:30'); // última visita, para o convite ser elegível
    booking.data_hora_inicio = at('2026-11-30', '10:00');
    await sendMaintenanceInvites(world.db as never);
    expect(world.sent).toHaveLength(before);
    addBooking({ telefone: ANA_DB, nome: 'Ana', start: at('2026-12-22', '17:00') });
    await sendTomorrowReminders(world.db as never);
    expect(world.sent).toHaveLength(before + 1);
    expect(world.sent[0].text).toContain('não vai mais receber convites');
  });

  it('lembrete da manhã + resposta "1" registra a presença sem usar IA', async () => {
    const booking = addBooking({ telefone: ANA_DB, nome: 'Ana Souza', start: at('2026-12-21', '10:30') });
    const report = await dailyReport(
      new NextRequest('https://studio.test/api/cron/daily-report', { headers: { authorization: 'Bearer cron-teste' } })
    );
    expect(report.status).toBe(200);
    expect(await report.text()).not.toContain('5555999990000');
    expect(booking.lembrete_2h_enviado).toBe(true);
    expect(world.sent.map((s) => s.number)).toEqual([ANA_DB, '5555999990000']);

    await receive('1');
    expect(world.aiCalls).toHaveLength(0);
    expect(world.sent.at(-1)!.text).toContain('Presença confirmada, Ana');
    expect(booking.observacoes).toContain('Presença confirmada');
  });
});
