/**
 * Utilitários de comunicação com a Evolution API (WhatsApp Gateway)
 * Regra: Linguagem natural e menus numéricos limpos (1, 2, 3), 100% compatível com iOS e Android
 */

function getEvolutionConfig() {
  const rawUrl = (process.env.EVOLUTION_API_URL || 'https://api.evolution.local').trim().replace(/\/$/, '');
  const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instance = (process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty').trim();
  return { baseUrl, apiKey, instance };
}

export async function sendWhatsAppPresence(
  recipientPhone: string,
  presence: 'composing' | 'paused' = 'composing',
  delayMs: number = 4500
): Promise<void> {
  try {
    const { baseUrl, apiKey, instance } = getEvolutionConfig();
    if (!apiKey) return;
    const cleanNumber = recipientPhone.replace(/\D/g, '');
    if (!cleanNumber) return;

    await fetch(`${baseUrl}/chat/sendPresence/${encodeURIComponent(instance)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: apiKey,
      },
      body: JSON.stringify({
        number: cleanNumber,
        delay: delayMs,
        presence,
      }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (error) {
    console.warn('Falha ao enviar status de digitação (sendPresence):', error);
  }
}

export async function sendWhatsAppMessage(
  recipientPhone: string,
  text: string,
  options?: { delayMs?: number }
): Promise<{ success: boolean; data?: any; error?: string }> {
  try {
    const { baseUrl, apiKey, instance } = getEvolutionConfig();
    // Normaliza telefone (apenas números)
    const cleanNumber = recipientPhone.replace(/\D/g, '');
    const delay = options?.delayMs ?? 1200;

    const response = await fetch(`${baseUrl}/message/sendText/${encodeURIComponent(instance)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: apiKey,
      },
      body: JSON.stringify({
        number: cleanNumber,
        delay, // delay humanizado de digitação (Evolution API v2)
        text,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`Erro Evolution API ao enviar mensagem para ${cleanNumber}:`, errText);
      return { success: false, error: errText };
    }

    const data = await response.json();
    return { success: true, data };
  } catch (error: any) {
    console.error('Falha na requisição sendWhatsAppMessage:', error);
    return { success: false, error: error?.message };
  }
}

/**
 * Obtém o buffer de áudio em base64 vindo de mensagem de áudio da Evolution API
 */
export async function fetchAudioBase64(messageKey: Record<string, unknown> | string): Promise<Buffer | null> {
  try {
    const { baseUrl, apiKey, instance } = getEvolutionConfig();
    const keyPayload = typeof messageKey === 'string' ? { id: messageKey } : messageKey;
    const response = await fetch(`${baseUrl}/chat/getBase64FromMediaMessage/${encodeURIComponent(instance)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: apiKey,
      },
      body: JSON.stringify({
        message: {
          key: keyPayload,
        },
        convertToMp4: false,
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      console.error('Erro ao baixar mídia da Evolution API:', await response.text());
      return null;
    }

    const json = await response.json();
    const base64Data = json.base64 || json.data;
    if (!base64Data || typeof base64Data !== 'string') return null;

    // Remove prefixo data:audio/...;base64, se houver
    const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/i, '').trim();
    if (!cleanBase64) return null;
    return Buffer.from(cleanBase64, 'base64');
  } catch (error) {
    console.error('Falha ao obter buffer de áudio:', error);
    return null;
  }
}
