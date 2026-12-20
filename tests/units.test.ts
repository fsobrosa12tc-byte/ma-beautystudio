import { describe, expect, it } from 'vitest';
import { asksToStopInvites } from '@/lib/chat-sessions';
import {
  claimsUnexecutedAction,
  expandMenuReply,
  normalizeDateInput,
  stripDorothyActionTags,
} from '@/lib/dorothy-actions';
import { extractPhoneFromText } from '@/lib/dorothy-engine';
import { computeFreeSlots } from '@/lib/google-calendar';
import { describeError, redactPii } from '@/lib/log-safe';
import { findCatalogService } from '@/lib/services-catalog';
import { DEFAULT_STUDIO_SCHEDULE_CONFIG } from '@/lib/studio-config';
import { getPhoneSearchVariants, phonesMatch } from '@/lib/whatsapp-phone';
import { at } from './world';

describe('telefones', () => {
  it('trata com e sem o 9º dígito como o mesmo número', () => {
    expect(phonesMatch('5555999289056', '555599289056')).toBe(true);
    expect(phonesMatch('(55) 99928-9056', '5555999289056')).toBe(true);
    expect(getPhoneSearchVariants('555599289056').candidates).toEqual(['5555999289056', '555599289056']);
  });
  it('não mistura DDDs diferentes com os mesmos 8 últimos dígitos', () => {
    expect(phonesMatch('5551999289056', '5555999289056')).toBe(false);
    expect(getPhoneSearchVariants('51999289056').candidates).not.toContain('5555999289056');
  });
  it('não aceita texto no filtro do banco e mantém número estrangeiro exato', () => {
    expect(getPhoneSearchVariants('abc,telefone.neq.x').orFilter).toBe('');
    expect(getPhoneSearchVariants('59899123456').candidates).toEqual(['59899123456']);
  });
  it('acha o telefone no meio da frase sem confundir com data', () => {
    expect(extractPhoneFromText('Ana Souza, 55 98000-1234, dia 22/12/2026')).toBe('5555980001234');
    expect(extractPhoneFromText('+55 (55) 98000-1234')).toBe('5555980001234');
    expect(extractPhoneFromText('dia 22/12/2026 às 14:00')).toBeNull();
  });
});

describe('catálogo e menus', () => {
  const catalog = [
    { nome: 'Banho de Gel', slug: 'banho-de-gel' },
    { nome: 'Alongamento Molde F1 e Soft Gel', slug: 'alongamento-f1-softgel' },
  ];
  it('não confunde resposta numérica com serviço', () => {
    expect(findCatalogService(catalog, '1')).toBeNull();
    expect(findCatalogService(catalog, 'F1')).toBeNull();
    expect(findCatalogService(catalog, 'gel')).toBeNull(); // ambíguo
    expect(findCatalogService(catalog, 'quero alongamento')?.slug).toBe('alongamento-f1-softgel');
  });
  it('troca o número pelo texto da opção do último menu', () => {
    const menu = 'Confirme:\n1 - *Confirmar Presença*\n2 - *Preciso Cancelar ou Reagendar*';
    expect(expandMenuReply('1', menu)).toBe('Confirmar Presença');
    expect(expandMenuReply(' 2. ', menu)).toBe('Preciso Cancelar ou Reagendar');
    expect(expandMenuReply('3', menu)).toBe('3');
    expect(expandMenuReply('1', undefined)).toBe('1');
  });
});

describe('descadastro de convites', () => {
  it.each(['PARAR', 'Não quero receber convites', 'não me mande mais mensagens', 'pare de enviar promoções', 'quero me descadastrar'])(
    'entende: %s',
    (text) => expect(asksToStopInvites(text)).toBe(true)
  );
  it.each(['quero cancelar meu horário', 'não quero esse horário', 'vi sua mensagem, quero agendar', 'não quero banho de gel'])(
    'não confunde: %s',
    (text) => expect(asksToStopInvites(text)).toBe(false)
  );
});

describe('falsa confirmação', () => {
  const booking = {
    id: 'a',
    dataHoraInicio: '',
    dataIso: '2026-12-22',
    dataBr: '22/12/2026',
    diaSemana: 'Terça-feira',
    horario: '14:00',
    clienteNome: 'Ana',
    servicoNome: 'Banho de Gel',
  };
  it.each([
    'Prontinho, Ana! ✨ Te esperamos.',
    'Seu agendamento foi confirmado para 22/12 às 14:00.',
    'Agendei seu Banho de Gel para terça.',
    'Seu horário está cancelado.',
  ])('recusa: %s', (text) => expect(claimsUnexecutedAction(text, [])).toBe(true));
  it.each([
    'Posso confirmar? Responda "Sim" para eu reservar.',
    'Assim que você confirmar, seu agendamento fica reservado.',
    'Seu horário ainda não foi confirmado.',
    'Qual dia fica melhor para você?',
    'Esse horário já está ocupado, tenho 15:00 ou 16:00.',
  ])('aceita: %s', (text) => expect(claimsUnexecutedAction(text, [])).toBe(false));
  it('aceita informar um horário que existe de verdade, mas não um cancelamento', () => {
    expect(claimsUnexecutedAction('Seu agendamento está confirmado para 22/12 às 14:00.', [booking])).toBe(false);
    expect(claimsUnexecutedAction('Seu agendamento de 22/12 às 14:00 foi cancelado.', [booking])).toBe(true);
  });
});

describe('agenda e utilitários', () => {
  it('respeita duração, expediente e ocupação', () => {
    const slots = computeFreeSlots({
      isoDate: '2026-12-22',
      durationMinutes: 120,
      config: DEFAULT_STUDIO_SCHEDULE_CONFIG,
      busyIntervals: [{ start: new Date(at('2026-12-22', '10:30')), end: new Date(at('2026-12-22', '15:00')) }],
      now: new Date(at('2026-12-21', '09:00')),
    }).map((s) => s.formattedTime);
    expect(slots).toEqual(['08:30', '15:00', '15:30', '16:00', '16:30', '17:00']);
  });
  it('recusa datas impossíveis', () => expect(normalizeDateInput('31/02/2027')).toBeNull());
  it('esconde telefone e e-mail nos logs, e mantém datas', () => {
    const text = redactPii('Cliente 5555999289056 ana@mail.com em 2026-12-22');
    expect(text).toBe('Cliente ***56 [email] em 2026-12-22');
    expect(describeError(new Error('falha (55) 99928-9056'))).not.toContain('9928');
  });
  it('remove a tag de ação, mesmo cortada', () => {
    expect(stripDorothyActionTags('Oi! [[ACTION:{"type":"CREATE"}]]')).toBe('Oi!');
    expect(stripDorothyActionTags('Oi! [[ACTION:{"type":"CRE')).toBe('Oi!');
  });
});
