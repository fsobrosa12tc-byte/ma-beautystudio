import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addBooking, at, resetWorld, world } from './world';

vi.mock('googleapis', async () => (await import('./world')).googleMock);
vi.mock('@/lib/supabase', async () => (await import('./world')).supabaseMock);

const { GET: reminders } = await import('@/app/api/cron/reminders/route');
const { GET: retention } = await import('@/app/api/cron/retention/route');

const request = (token = 'cron-teste') =>
  new NextRequest('https://studio.test/api/cron', { headers: { authorization: `Bearer ${token}` } });

beforeEach(resetWorld);

describe('rotinas diárias', () => {
  it('exige o segredo do cron', async () => {
    expect((await reminders(request('errado'))).status).toBe(401);
  });

  it('lembra hoje e amanhã uma única vez', async () => {
    addBooking({ telefone: '5555991110001', nome: 'Hoje', start: at('2026-12-21', '15:00') });
    addBooking({ telefone: '5555991110002', nome: 'Amanhã', start: at('2026-12-22', '17:00') });
    addBooking({ telefone: '5555991110003', nome: 'Depois', start: at('2026-12-23', '09:00') });
    await reminders(request());
    await reminders(request());
    expect(world.sent.map((s) => s.number)).toEqual(['5555991110001', '5555991110002']);
    expect(world.sent[1].text).toContain('amanhã (22/12) às *17:00*');
    const session = world.db.tables.chat_sessions.find((s) => s.telefone === '555591110002');
    expect(JSON.stringify(session?.historico_mensagens)).toContain('Confirmar Presença');
  });

  it('se o envio falha, o lembrete fica pendente e a rotina acusa', async () => {
    const booking = addBooking({ telefone: '5555991110001', nome: 'Hoje', start: at('2026-12-21', '15:00') });
    world.sendFails = true;
    expect((await (await reminders(request())).json()).success).toBe(false);
    expect(booking.lembrete_2h_enviado).toBe(false);
  });

  it('com o WhatsApp desconectado, acusa a falha e ainda conclui atendimentos passados', async () => {
    const past = addBooking({ telefone: '5555991110001', nome: 'Ontem', start: at('2026-12-20', '10:00') });
    world.whatsappState = 'close';
    expect((await reminders(request())).status).toBe(503);
    expect((await retention(request())).status).toBe(503);
    expect(past.status).toBe('concluido');
    expect(past.avaliacao_enviada).toBe(false);
  });

  it('pede avaliação e convida para manutenção só quem ainda não voltou', async () => {
    const avaliada = { avaliacao_enviada: true };
    addBooking({ telefone: '5555991110001', nome: 'Ontem', start: at('2026-12-20', '10:00'), servico: 'blindagem' });
    addBooking({ telefone: '5555991110002', nome: 'Sumida', start: at('2026-12-01', '10:00'), extra: avaliada });
    addBooking({ telefone: '5555991110003', nome: 'Voltou', start: at('2026-12-01', '13:00'), extra: avaliada });
    addBooking({ telefone: '5555991110003', nome: 'Voltou', start: at('2026-12-28', '10:00') });
    await retention(request());
    expect(world.sent.map((s) => s.number)).toEqual(['5555991110001', '5555991110002']);
    expect(world.sent[1].text).toContain('19 dias');
  });
});
