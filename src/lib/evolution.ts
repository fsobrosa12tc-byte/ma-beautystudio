/**
 * Utilitários de comunicação com a Evolution API (WhatsApp Gateway)
 * Regra: Linguagem natural e menus numéricos limpos (1, 2, 3), 100% compatível com iOS e Android
 */

const EVOLUTION_API_URL = process.env.EVOLUTION_API_URL?.replace(/\/$/, '') || 'https://api.evolution.local';
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || '';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty';

export async function sendWhatsAppMessage(
  recipientPhone: string,
  text: string
): Promise<{ success: boolean; data?: any; error?: string }> {
  try {
    // Normaliza telefone (apenas números)
    const cleanNumber = recipientPhone.replace(/\D/g, '');

    const response = await fetch(`${EVOLUTION_API_URL}/message/sendText/${EVOLUTION_INSTANCE}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: EVOLUTION_API_KEY,
      },
      body: JSON.stringify({
        number: cleanNumber,
        options: {
          delay: 1200, // delay humanizado de digitação
          presence: 'composing',
        },
        textMessage: {
          text,
        },
      }),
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
export async function fetchAudioBase64(messageKeyId: string): Promise<Buffer | null> {
  try {
    const response = await fetch(`${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${EVOLUTION_INSTANCE}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: EVOLUTION_API_KEY,
      },
      body: JSON.stringify({
        message: {
          key: {
            id: messageKeyId,
          },
        },
        convertToMp4: false,
      }),
    });

    if (!response.ok) {
      console.error('Erro ao baixar mídia da Evolution API:', await response.text());
      return null;
    }

    const json = await response.json();
    const base64Data = json.base64 || json.data;
    if (!base64Data) return null;

    // Remove prefixo data:audio/...;base64, se houver
    const cleanBase64 = base64Data.replace(/^data:audio\/\w+;base64,/, '');
    return Buffer.from(cleanBase64, 'base64');
  } catch (error) {
    console.error('Falha ao obter buffer de áudio:', error);
    return null;
  }
}
