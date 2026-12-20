/**
 * Comunicação com a Evolution API (WhatsApp Gateway).
 * Regra: linguagem natural e menus numéricos limpos (1, 2, 3), compatível com iOS e Android.
 */
import { describeError, logError, redactPii } from './log-safe';
import { getEvolutionWebhookSecret } from './request-auth';
import { SITE_URL } from './site';

export function evolutionConfig() {
  const rawUrl = (process.env.EVOLUTION_API_URL || '').trim().replace(/\/+$/, '');
  const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instanceName = (process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty').trim();
  return {
    baseUrl,
    apiKey,
    instanceName,
    instance: encodeURIComponent(instanceName),
    configured: Boolean(rawUrl && apiKey),
  };
}

export interface EvolutionResponse {
  ok: boolean;
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- o formato varia entre versões da Evolution
  json: any;
  rawText: string;
}

export async function evolutionFetch(
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  body?: unknown,
  timeoutMs = 8_000
): Promise<EvolutionResponse> {
  const { baseUrl, apiKey, configured } = evolutionConfig();
  if (!configured) throw new Error('Evolution API não configurada.');
  const headers: Record<string, string> = { apikey: apiKey };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawText = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    // resposta não-JSON
  }
  return { ok: res.ok, status: res.status, json, rawText };
}

/** Registra a falha sem telefones. */
export function logEvolutionFailure(label: string, r: EvolutionResponse): void {
  console.error('[EVOLUTION ERROR]', redactPii(`${label} HTTP ${r.status} ${r.rawText}`).slice(0, 300));
}

/** Estado da conexão: `open`, `connecting`, `close` ou `missing` (instância inexistente). */
export async function getEvolutionState(): Promise<string> {
  const r = await evolutionFetch(`/instance/connectionState/${evolutionConfig().instance}`);
  if (r.ok) return r.json?.instance?.state || r.json?.state || 'unknown';
  if (r.status === 404) return 'missing';
  logEvolutionFailure('GET /instance/connectionState', r);
  throw new Error(`connectionState HTTP ${r.status}`);
}

export async function isWhatsAppConnected(): Promise<boolean> {
  try {
    return (await getEvolutionState()) === 'open';
  } catch (error) {
    logError('[EVOLUTION ERROR] Falha ao consultar conexão:', error);
    return false;
  }
}

export interface SendResult {
  success: boolean;
  /** Número como o WhatsApp o conhece (pode vir sem o 9º dígito): é a chave da conversa. */
  jidPhone?: string;
  error?: string;
}

export async function sendWhatsAppMessage(
  recipientPhone: string,
  text: string,
  options?: { delayMs?: number }
): Promise<SendResult> {
  try {
    const r = await evolutionFetch(`/message/sendText/${evolutionConfig().instance}`, 'POST', {
      number: recipientPhone.replace(/\D/g, ''),
      delay: options?.delayMs ?? 1200, // digitação simulada pela própria Evolution
      text,
    });
    if (!r.ok) {
      logEvolutionFailure('POST /message/sendText', r);
      return { success: false, error: `HTTP ${r.status}` };
    }
    const jid: unknown = r.json?.key?.remoteJid;
    const jidPhone =
      typeof jid === 'string' && jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0].replace(/\D/g, '') : undefined;
    return { success: true, jidPhone };
  } catch (error) {
    logError('[EVOLUTION ERROR] Falha ao enviar mensagem:', error);
    return { success: false, error: describeError(error) };
  }
}

export function decodeBase64Media(value: unknown): Buffer | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/^data:[^,]*;base64,/i, '').trim();
  return clean ? Buffer.from(clean, 'base64') : null;
}

/** Baixa o áudio de uma mensagem recebida. */
export async function fetchAudioBase64(messageKey: Record<string, unknown>): Promise<Buffer | null> {
  try {
    const r = await evolutionFetch(
      `/chat/getBase64FromMediaMessage/${evolutionConfig().instance}`,
      'POST',
      { message: { key: messageKey }, convertToMp4: false },
      10_000
    );
    if (!r.ok) {
      logEvolutionFailure('POST /chat/getBase64FromMediaMessage', r);
      return null;
    }
    return decodeBase64Media(r.json?.base64 || r.json?.data);
  } catch (error) {
    logError('[EVOLUTION ERROR] Falha ao baixar áudio:', error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

/** Configuração do webhook da Dorothy, com o segredo na URL para só a nossa Evolution ser aceita. */
export function getWebhookPayload() {
  const base = (process.env.EVOLUTION_WEBHOOK_PUBLIC_URL || SITE_URL).trim().replace(/\/+$/, '');
  const secret = getEvolutionWebhookSecret();
  return {
    enabled: true,
    url: `${base}/api/webhooks/evolution${secret ? `?secret=${encodeURIComponent(secret)}` : ''}`,
    webhookByEvents: false,
    webhookBase64: true,
    events: ['MESSAGES_UPSERT'],
  };
}

function isWebhookMatching(raw: EvolutionResponse['json'], targetUrl: string): boolean {
  const cfg = raw?.webhook ?? raw;
  if (!cfg || typeof cfg !== 'object') return false;
  const events: unknown[] = Array.isArray(cfg.events) ? cfg.events : [];
  return (
    cfg.enabled === true &&
    cfg.url === targetUrl &&
    (cfg.webhookByEvents ?? cfg.webhook_by_events) === false &&
    (cfg.webhookBase64 ?? cfg.webhook_base64) === true &&
    events.length === 1 &&
    events[0] === 'MESSAGES_UPSERT'
  );
}

/** Garante que a Evolution envia as mensagens para o endereço certo, com o segredo atual. */
export async function ensureEvolutionWebhookConfigured(): Promise<boolean> {
  try {
    const { instance } = evolutionConfig();
    const payload = getWebhookPayload();
    const current = await evolutionFetch(`/webhook/find/${instance}`);
    if (current.ok && isWebhookMatching(current.json, payload.url)) return true;

    let setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', payload);
    if (!setRes.ok && setRes.status === 400) {
      setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', { webhook: payload });
    }
    // Só o status: o corpo da resposta repete a URL com o segredo.
    if (!setRes.ok) console.error('[EVOLUTION ERROR]', `POST /webhook/set HTTP ${setRes.status}`);
    return setRes.ok;
  } catch (error) {
    logError('[EVOLUTION ERROR] Falha ao sincronizar webhook:', error);
    return false;
  }
}
