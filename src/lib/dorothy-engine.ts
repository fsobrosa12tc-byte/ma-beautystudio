import { buildTemporalAnchor } from './date-anchor';
import { processConciergeMessage } from './concierge-agent';
import { getPhoneSearchVariants } from './dorothy-actions';
import { getSupabaseServerClient } from './supabase';

export { processConciergeMessage };

export interface DorothyChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface DetectedWebClient {
  name: string | null;
  phone: string | null;
}

/**
 * Extrai telefone brasileiro (com ou sem DDI 55, DDD + 8/9 dígitos) de texto livre do chat,
 * ignorando datas (ex.: 14/12/2026, 30/12) e retornando dígitos normalizados (ex.: 5555991316463).
 */
export function extractPhoneFromText(text: string): string | null {
  if (!text) return null;
  // Remove datas comuns antes de procurar sequências numéricas
  const withoutDates = text.replace(/\b\d{1,4}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ');
  const candidates = withoutDates.match(/(?:\+?55\s*)?(?:\(?\d{2}\)?\s*)?(?:9?\s*\d{4}[-\s.]?\d{4})\b/g);
  if (!candidates) return null;

  for (const raw of candidates) {
    const digits = raw.replace(/\D/g, '');
    if (digits.length === 10 || digits.length === 11) {
      return `55${digits}`;
    }
    if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
      return digits;
    }
  }
  return null;
}

/**
 * Executa um turno da Dorothy no canal Web (/api/chat), reutilizando 100%
 * do motor unificado (âncora temporal, agenda unificada, ações reais CREATE/UPDATE/CANCEL e IA).
 */
export async function runDorothyWebTurn(params: {
  messages: DorothyChatMessage[];
  clientPhone?: string | null;
  clientName?: string | null;
}): Promise<{ reply: string; detectedClient: DetectedWebClient }> {
  const cleanMessages = params.messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.trim() }));

  const lastUserIdx = [...cleanMessages].reverse().findIndex((m) => m.role === 'user');
  if (lastUserIdx === -1) {
    throw new Error('Envie uma mensagem para conversar com a Dorothy.');
  }

  const actualLastUserIdx = cleanMessages.length - 1 - lastUserIdx;
  const userMessage = cleanMessages[actualLastUserIdx].content;
  const conversationHistory = cleanMessages.slice(0, actualLastUserIdx);

  let effectivePhone = (params.clientPhone || '').replace(/\D/g, '');
  if (effectivePhone.length === 10 || effectivePhone.length === 11) {
    effectivePhone = `55${effectivePhone}`;
  }

  if (effectivePhone.length < 8) {
    const userTextsToScan = [
      userMessage,
      ...conversationHistory
        .filter((m) => m.role === 'user')
        .reverse()
        .map((m) => m.content),
    ];
    for (const txt of userTextsToScan) {
      const found = extractPhoneFromText(txt);
      if (found) {
        effectivePhone = found;
        break;
      }
    }
  }

  const temporalAnchor = buildTemporalAnchor();
  const reply = await processConciergeMessage({
    userPhone: effectivePhone,
    userName: params.clientName?.trim() || undefined,
    userMessage,
    conversationHistory,
    temporalAnchor,
    channel: 'web',
  });

  let detectedName: string | null = params.clientName?.trim() || null;
  if (effectivePhone.length >= 8) {
    const variants = getPhoneSearchVariants(effectivePhone);
    if (variants.orFilter) {
      const supabase = getSupabaseServerClient();
      const { data: clienteRow } = await supabase
        .from('clientes')
        .select('nome, telefone')
        .or(variants.orFilter)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (clienteRow?.nome?.trim()) {
        detectedName = clienteRow.nome.trim();
      }
      if (clienteRow?.telefone?.trim()) {
        effectivePhone = clienteRow.telefone.replace(/\D/g, '') || effectivePhone;
      }
    }
  }

  return {
    reply,
    detectedClient: {
      name: detectedName,
      phone: effectivePhone.length >= 8 ? effectivePhone : null,
    },
  };
}
