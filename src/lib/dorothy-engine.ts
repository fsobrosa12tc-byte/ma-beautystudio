import { processConciergeMessage } from './concierge-agent';
import { getPhoneSearchVariants } from './whatsapp-phone';

export interface DorothyChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Extrai telefone brasileiro (com ou sem DDI 55, DDD + 8/9 dígitos) de texto livre do chat,
 * ignorando datas (ex.: 14/12/2026, 30/12).
 */
export function extractPhoneFromText(text: string): string | null {
  const withoutDates = text.replace(/\b\d{1,4}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ');
  const matches = withoutDates.match(/(?<!\d)(?:\+?55\s*)?\(?\d{2}\)?\s*9?\s*\d{4}[-\s.]?\d{4}(?!\d)/g) || [];
  for (const raw of matches) {
    const { candidates, canonical } = getPhoneSearchVariants(raw);
    if (candidates.length > 0) return canonical;
  }
  return null;
}

/**
 * Turno da Dorothy no chat do site. O telefone é apenas o que a visitante digitou, sem prova de que
 * é dela: serve para contato em um agendamento novo e nunca para ler ou alterar cadastros.
 */
export async function runDorothyWebTurn(params: {
  messages: DorothyChatMessage[];
  clientPhone: string | null;
  allowBooking: () => Promise<boolean>;
}): Promise<{ reply: string; clientPhone: string | null }> {
  const lastUserIdx = params.messages.map((m) => m.role).lastIndexOf('user');
  if (lastUserIdx === -1) throw new Error('Nenhuma mensagem da cliente.');
  const history = params.messages.slice(0, lastUserIdx);
  const userMessage = params.messages[lastUserIdx].content;

  // O número digitado por último vale mais do que o guardado no navegador.
  const userTexts = [...history.filter((m) => m.role === 'user').map((m) => m.content), userMessage].reverse();
  const typed = userTexts.map(extractPhoneFromText).find(Boolean);
  const stored = getPhoneSearchVariants(params.clientPhone || '');
  const phone = typed || (stored.candidates.length > 0 ? stored.canonical : '');

  const reply = await processConciergeMessage({
    identity: { phone, verified: false },
    userMessage,
    conversationHistory: history,
    allowBooking: params.allowBooking,
  });
  return { reply, clientPhone: phone || null };
}
