import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelAppointmentEvent, createAppointmentEvent, updateAppointmentEvent } from '@/lib/google-calendar';
import { addBooking, at, resetWorld, world } from './world';

vi.mock('googleapis', async () => (await import('./world')).googleMock);
vi.mock('@/lib/supabase', async () => (await import('./world')).supabaseMock);

const ANA = '5555980001234';
const base = { clienteNome: 'Ana', clienteTelefone: ANA, servicoNome: 'Banho de Gel', telefoneVerificado: true };
const gone = Object.assign(new Error('Not Found'), { status: 404 });

beforeEach(() => {
  resetWorld();
  world.calendarFailure = Object.assign(new Error('Google fora do ar'), { status: 503 });
});

describe('banco e Google Agenda juntos', () => {
  it('duas reservas simultâneas do mesmo horário: só uma entra', async () => {
    const results = await Promise.all(
      [ANA, '5555988887777'].map((clienteTelefone) =>
        createAppointmentEvent({ ...base, clienteTelefone, dataHoraInicioIso: at('2026-12-22', '14:00') })
      )
    );
    expect(results.map((r) => r.success).sort()).toEqual([false, true]);
    expect(results.find((r) => !r.success)?.motivo).toBe('HORARIO_OCUPADO');
    expect(world.events).toHaveLength(1);
    expect(world.db.tables.agendamentos).toHaveLength(1);
  });

  it('se o banco falha ao criar, o evento do Google é removido', async () => {
    world.db.failOn = (table, operation) => (table === 'agendamentos' && operation === 'insert' ? 'falha' : null);
    const res = await createAppointmentEvent({ ...base, dataHoraInicioIso: at('2026-12-22', '14:00') });
    expect(res.success).toBe(false);
    expect(world.events).toHaveLength(0);
  });

  it('recusa fim de semana fechado, fora do expediente e horário passado', async () => {
    const create = (iso: string) => createAppointmentEvent({ ...base, dataHoraInicioIso: iso });
    expect((await create(at('2026-12-26', '10:00'))).motivo).toBe('DIA_FECHADO');
    expect((await create(at('2026-12-22', '20:00'))).motivo).toBe('FORA_EXPEDIENTE');
    expect((await create(at('2026-12-21', '08:30'))).success).toBe(false);
    expect(world.db.tables.agendamentos).toHaveLength(0);
  });

  it('se o Google recusa a remarcação, o banco volta ao horário anterior', async () => {
    const booking = addBooking({ telefone: ANA, nome: 'Ana', start: at('2026-12-22', '14:00') });
    world.calendarFails = 'patch';
    const res = await updateAppointmentEvent({
      agendamentoId: String(booking.id),
      novaDataHoraInicioIso: at('2026-12-23', '10:00'),
    });
    expect(res.success).toBe(false);
    expect(booking.data_hora_inicio).toBe(at('2026-12-22', '14:00'));
  });

  it('se o Google recusa o cancelamento, o agendamento continua ativo', async () => {
    const booking = addBooking({ telefone: ANA, nome: 'Ana', start: at('2026-12-22', '14:00') });
    world.calendarFails = 'delete';
    expect((await cancelAppointmentEvent({ agendamentoId: String(booking.id) })).success).toBe(false);
    expect(booking.status).toBe('confirmado');
  });

  it('evento já apagado no Google não impede o cancelamento; observações são mantidas', async () => {
    const booking = addBooking({
      telefone: ANA,
      nome: 'Ana',
      start: at('2026-12-22', '14:00'),
      extra: { observacoes: 'alergia' },
    });
    world.calendarFails = 'delete';
    world.calendarFailure = gone;
    const agendamentoId = String(booking.id);
    expect((await cancelAppointmentEvent({ agendamentoId, motivo: 'viagem' })).success).toBe(true);
    expect(booking).toMatchObject({ status: 'cancelado', observacoes: 'alergia | Cancelado. Motivo: viagem' });
    expect((await updateAppointmentEvent({ agendamentoId, novoNomeCliente: 'X' })).success).toBe(false);
  });

  it('evento já apagado no Google é recriado na remarcação', async () => {
    const booking = addBooking({ telefone: ANA, nome: 'Ana', start: at('2026-12-22', '14:00') });
    world.events = [];
    world.calendarFails = 'patch';
    world.calendarFailure = gone;
    const res = await updateAppointmentEvent({
      agendamentoId: String(booking.id),
      novaDataHoraInicioIso: at('2026-12-23', '10:00'),
    });
    expect(res.success).toBe(true);
    expect(world.events).toHaveLength(1);
    expect(booking.google_event_id).toBe(world.events[0].id);
  });
});
