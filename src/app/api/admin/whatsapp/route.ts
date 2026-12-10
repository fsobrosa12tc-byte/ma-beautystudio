import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/admin-auth';
import { STUDIO_CONFIG } from '@/lib/constants';
import { alternatePhone, normalizePhone, preferredPairingNumber } from '@/lib/whatsapp-phone';

export const dynamic = 'force-dynamic';
// O reset da sessão encadeia várias chamadas à Evolution (logout, espera, connect, polling do QR).
// Sem isto a Vercel corta a função em ~10s e o painel mostra "não foi possível falar com o servidor".
export const maxDuration = 60;

const DEFAULT_SITE_URL = 'https://ma-beautystudio-theta.vercel.app';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* Números de telefone                                                 */
/* ------------------------------------------------------------------ */

function suggestedPhone(): string {
  const raw =
    process.env.OWNER_WHATSAPP_NUMBER ||
    process.env.OWNER_PHONE_NUMBER ||
    process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ||
    STUDIO_CONFIG.whatsappNumber ||
    '';
  return normalizePhone(raw) || '';
}

/* ------------------------------------------------------------------ */
/* Evolution API                                                       */
/* ------------------------------------------------------------------ */

function evolutionConfig() {
  const rawUrl = (process.env.EVOLUTION_API_URL || '').trim().replace(/\/$/, '');
  const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instanceName = (process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty').trim();
  const instance = encodeURIComponent(instanceName);
  return { baseUrl, apiKey, instanceName, instance, configured: Boolean(rawUrl && apiKey) };
}

async function evolutionFetch(
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  body?: unknown,
  timeoutMs = 8_000
) {
  const { baseUrl, apiKey } = evolutionConfig();
  const headers: Record<string, string> = { apikey: apiKey };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // resposta não-JSON
  }
  return { ok: res.ok, status: res.status, json, rawText: text };
}

function logErr(label: string, r: { status: number; json: any; rawText: string }) {
  console.error('[ADMIN WHATSAPP ERROR]', `${label} HTTP ${r.status}`, r.json || r.rawText);
}

async function getState(): Promise<{ state: string; missingInstance: boolean }> {
  const { instance } = evolutionConfig();
  const r = await evolutionFetch(`/instance/connectionState/${instance}`);
  if (!r.ok) {
    logErr(`GET /instance/connectionState/${instance}`, r);
    if (r.status === 404) return { state: 'missing', missingInstance: true };
    throw new Error(`connectionState HTTP ${r.status}`);
  }
  return { state: r.json?.instance?.state || r.json?.state || 'unknown', missingInstance: false };
}

/** Número (apenas dígitos) da conta WhatsApp conectada na instância, se a Evolution informar. */
async function fetchConnectedNumber(): Promise<string | null> {
  try {
    const { instanceName } = evolutionConfig();
    const r = await evolutionFetch(`/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`);
    if (!r.ok) return null;
    const item = Array.isArray(r.json) ? r.json[0] : r.json;
    const raw: unknown = item?.ownerJid || item?.owner || item?.instance?.owner || item?.number;
    const digits = typeof raw === 'string' ? raw.split('@')[0].replace(/\D/g, '') : '';
    return digits.length >= 10 ? digits : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Webhook                                                             */
/* ------------------------------------------------------------------ */

/**
 * URL do webhook que a Dorothy recebe. Se EVOLUTION_WEBHOOK_SECRET existir, o segredo vai na URL:
 * o webhook rejeita (401) qualquer chamada sem ele e, antes, este painel regravava a URL sem o
 * segredo — o WhatsApp conectava, mas a Dorothy nunca recebia mensagens.
 */
function buildWebhookUrl(): string {
  const base = (
    process.env.EVOLUTION_WEBHOOK_PUBLIC_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    DEFAULT_SITE_URL
  )
    .trim()
    .replace(/\/$/, '');
  const url = `${base}/api/webhooks/evolution`;
  const secret = (process.env.EVOLUTION_WEBHOOK_SECRET || '').trim();
  return secret ? `${url}?secret=${encodeURIComponent(secret)}` : url;
}

function getWebhookConfig() {
  const url = buildWebhookUrl();
  return {
    url,
    payload: {
      enabled: true,
      url,
      webhookByEvents: false,
      webhookBase64: true,
      events: ['MESSAGES_UPSERT'],
    },
  };
}

function isWebhookMatching(raw: any, targetUrl: string): boolean {
  const cfg = raw?.webhook ?? raw;
  if (!cfg || typeof cfg !== 'object') return false;
  const events: unknown[] = Array.isArray(cfg.events) ? cfg.events : [];
  const byEvents = cfg.webhookByEvents ?? cfg.webhook_by_events;
  const base64 = cfg.webhookBase64 ?? cfg.webhook_base64;
  return (
    cfg.enabled === true &&
    cfg.url === targetUrl &&
    byEvents === false &&
    base64 === true &&
    events.length === 1 &&
    events[0] === 'MESSAGES_UPSERT'
  );
}

async function ensureEvolutionWebhookConfigured(instance: string): Promise<boolean> {
  try {
    const { url, payload } = getWebhookConfig();
    const current = await evolutionFetch(`/webhook/find/${instance}`);
    if (current.ok && isWebhookMatching(current.json, url)) return true;

    let setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', payload);
    if (!setRes.ok && setRes.status === 400) {
      setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', { webhook: payload });
    }
    if (!setRes.ok) {
      logErr(`POST /webhook/set/${instance}`, setRes);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[ADMIN WHATSAPP ERROR]', 'ensureEvolutionWebhookConfigured', err);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* QR Code / código de pareamento                                      */
/* ------------------------------------------------------------------ */

interface QrData {
  qrCodeBase64: string | null;
  pairingCode: string | null;
  count: number | null;
}

function parseQr(json: any): QrData {
  const src = json?.qrcode && typeof json.qrcode === 'object' ? json.qrcode : json;
  const base64: string | undefined = src?.base64 || json?.base64;
  const pairingCode: string | null = src?.pairingCode || json?.pairingCode || null;
  return {
    qrCodeBase64: base64 ? (base64.startsWith('data:') ? base64 : `data:image/png;base64,${base64}`) : null,
    pairingCode,
    count: typeof src?.count === 'number' ? src.count : null,
  };
}

/**
 * Lê o QR/código em cache da instância. SÓ É SEGURO com a instância em `connecting`:
 * nesse estado a Evolution apenas devolve o que já gerou. Em `close`, um connect sem número
 * criaria uma sessão nova SEM código de pareamento.
 */
async function readCachedQr(instance: string): Promise<QrData> {
  const r = await evolutionFetch(`/instance/connect/${instance}`);
  if (!r.ok) {
    logErr(`GET /instance/connect/${instance}`, r);
    return { qrCodeBase64: null, pairingCode: null, count: null };
  }
  return parseQr(r.json);
}

/** Aguarda a instância chegar a um dos estados. */
async function waitForState(targets: string[], timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = 'unknown';
  while (Date.now() < deadline) {
    try {
      last = (await getState()).state;
      if (targets.includes(last)) return last;
    } catch {
      // tenta de novo
    }
    await sleep(1_000);
  }
  return last;
}

/** Espera a Evolution gerar o QR (e o código, quando pedido). O QR demora alguns segundos após o connect. */
async function pollQr(instance: string, needPairing: boolean, budgetMs = 14_000): Promise<QrData> {
  const deadline = Date.now() + budgetMs;
  let best: QrData = { qrCodeBase64: null, pairingCode: null, count: null };
  while (Date.now() < deadline) {
    const { state } = await getState().catch(() => ({ state: 'unknown' }));
    if (state === 'open') return best;
    if (state === 'connecting') {
      best = await readCachedQr(instance);
      if (best.qrCodeBase64 && (!needPairing || best.pairingCode)) return best;
    }
    await sleep(1_500);
  }
  return best;
}

/**
 * Inicia uma sessão nova.
 *
 * Regra da Evolution (instance.controller.ts → connectToWhatsapp):
 *   - estado `connecting`: devolve o QR em cache e IGNORA `?number=` → nunca gera código de 8 dígitos;
 *   - estado `close`: cria o socket já com o número → gera QR + código de pareamento.
 * Por isso o caminho é: logout → esperar `close` → connect?number=. Não usamos /instance/restart,
 * pois ele reconecta SEM número e o código de pareamento nunca aparece.
 */
async function startFreshSession(opts: {
  state: string;
  missingInstance: boolean;
  number: string | null;
}): Promise<{ created: boolean }> {
  const { instance, instanceName } = evolutionConfig();
  const { payload: webhookPayload } = getWebhookConfig();

  const create = async () => {
    const res = await evolutionFetch('/instance/create', 'POST', {
      instanceName,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
      ...(opts.number ? { number: opts.number } : {}),
      webhook: {
        ...webhookPayload,
        // formato aceito pelo DTO de criação da v2
        byEvents: webhookPayload.webhookByEvents,
        base64: webhookPayload.webhookBase64,
      },
    });
    if (!res.ok) logErr('POST /instance/create', res);
    return res.ok;
  };

  if (opts.missingInstance) {
    await create();
    return { created: true };
  }

  if (opts.state !== 'close') {
    const logoutRes = await evolutionFetch(`/instance/logout/${instance}`, 'DELETE');
    if (!logoutRes.ok && logoutRes.status !== 400 && logoutRes.status !== 404) {
      logErr(`DELETE /instance/logout/${instance}`, logoutRes);
    }
    const reached = await waitForState(['close'], 10_000);
    if (reached !== 'close') {
      // O logout não derrubou a sessão: recria a instância do zero (já com o número).
      const del = await evolutionFetch(`/instance/delete/${instance}`, 'DELETE');
      if (!del.ok && del.status !== 404) logErr(`DELETE /instance/delete/${instance}`, del);
      await sleep(1_500);
      await create();
      return { created: true };
    }
  }

  const path = `/instance/connect/${instance}${opts.number ? `?number=${encodeURIComponent(opts.number)}` : ''}`;
  const connect = await evolutionFetch(path, 'GET', undefined, 10_000);
  if (!connect.ok) logErr(`GET ${path}`, connect);
  return { created: false };
}

// Duas gerações simultâneas (duplo toque, duas abas) fazem um logout derrubar a sessão que o outro
// acabou de criar — visto no log da Railway (LOGOUT 4s depois do connect, sem QR). Trava best-effort.
let startInFlight = false;

class BusyError extends Error {}

async function startAndCollect(number: string | null, state: string, missingInstance: boolean) {
  if (startInFlight) throw new BusyError('busy');
  startInFlight = true;
  try {
    const { instance } = evolutionConfig();
    await startFreshSession({ state, missingInstance, number });
    const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
    const qr = await pollQr(instance, Boolean(number));
    return { webhookSynced, qr };
  } finally {
    startInFlight = false;
  }
}

const BUSY_RESPONSE = () =>
  NextResponse.json(
    { error: 'Já existe uma geração de código em andamento. Aguarde uns segundos e tente de novo.' },
    { status: 409 }
  );

/* ------------------------------------------------------------------ */
/* Respostas                                                           */
/* ------------------------------------------------------------------ */

function payload(extra: Record<string, unknown>) {
  return {
    checkedAt: new Date().toISOString(),
    suggestedNumber: suggestedPhone(),
    ...extra,
  };
}

function qrResponse(state: string, number: string | null, webhookSynced: boolean | undefined, qr: QrData) {
  const failed = !qr.qrCodeBase64 && !qr.pairingCode;
  return NextResponse.json(
    payload({
      connected: false,
      state,
      webhookSynced,
      number,
      alternateNumber: number ? alternatePhone(number) : null,
      qrCodeBase64: qr.qrCodeBase64,
      pairingCode: qr.pairingCode,
      ...(failed
        ? { error: 'A Evolution API não gerou o QR Code a tempo. Aguarde alguns segundos e tente novamente.' }
        : {}),
    }),
    { status: failed ? 502 : 200 }
  );
}

/**
 * GET /api/admin/whatsapp
 *  - ?action=status  → apenas connectionState
 *  - ?action=qr      → QR/código atuais em cache (somente leitura; seguro para polling)
 *  - ?action=connect → (padrão) se desconectado e SEM sessão ativa, inicia uma; se já estiver
 *                      `connecting`, só devolve o QR atual (NÃO derruba quem está escaneando)
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { instance, configured } = evolutionConfig();
  if (!configured) {
    return NextResponse.json({ error: 'Evolution API não configurada no servidor' }, { status: 500 });
  }

  const params = req.nextUrl.searchParams;
  const action = params.get('poll') === '1' ? 'status' : params.get('action') || 'connect';

  try {
    const { state, missingInstance } = await getState();

    if (action === 'status') {
      return NextResponse.json(payload({ connected: state === 'open', state }));
    }

    if (state === 'open') {
      // Também no polling: é aqui que o painel descobre que o iPhone terminou de parear.
      const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
      const connectedNumber = await fetchConnectedNumber();
      return NextResponse.json(payload({ connected: true, state, webhookSynced, connectedNumber }));
    }

    if (state === 'connecting') {
      const qr = await readCachedQr(instance);
      return NextResponse.json(
        payload({
          connected: false,
          state,
          qrCodeBase64: qr.qrCodeBase64,
          pairingCode: qr.pairingCode,
          count: qr.count,
        })
      );
    }

    // close / missing
    if (action === 'qr') {
      return NextResponse.json(payload({ connected: false, state, needsStart: true }));
    }

    const { webhookSynced, qr } = await startAndCollect(null, state, missingInstance);
    return qrResponse(state, null, webhookSynced, qr);
  } catch (err) {
    if (err instanceof BusyError) return BUSY_RESPONSE();
    console.error('[ADMIN WHATSAPP ERROR]', 'GET /api/admin/whatsapp:', err);
    return NextResponse.json({ error: 'Falha ao consultar a Evolution API' }, { status: 502 });
  }
}

/**
 * POST /api/admin/whatsapp
 *  - { action: "pair", number }  → sessão nova COM o número informado (QR + código de 8 dígitos)
 *  - { action: "reset" | "connect" } → sessão nova só com QR
 *  - { action: "logout" } (padrão) → desconecta o aparelho atual
 */
export async function POST(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { instance, configured } = evolutionConfig();
  if (!configured) {
    return NextResponse.json({ error: 'Evolution API não configurada no servidor' }, { status: 500 });
  }

  let body: { action?: string; number?: string } = {};
  try {
    body = (await req.json()) as { action?: string; number?: string };
  } catch {
    // corpo vazio mantém ação padrão 'logout'
  }
  const action = body?.action || 'logout';

  try {
    if (action === 'pair' || action === 'reset' || action === 'connect') {
      let number: string | null = null;
      if (action === 'pair') {
        const typed = normalizePhone(body?.number);
        // O painel já manda a forma alternativa quando o usuário aciona "tentar sem/com o 9":
        // nesse caso `exact` evita que a preferência automática desfaça a escolha dele.
        number = typed && !(body as { exact?: boolean }).exact ? preferredPairingNumber(typed) : typed;
        if (!number) {
          return NextResponse.json(
            { error: 'Número inválido. Digite o número do WhatsApp do iPhone com DDD, ex.: (55) 99928-9056.' },
            { status: 400 }
          );
        }
      }

      const { state, missingInstance } = await getState();
      if (state === 'open' && action === 'connect') {
        const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
        return NextResponse.json(payload({ connected: true, state, webhookSynced, connectedNumber: await fetchConnectedNumber() }));
      }

      const { webhookSynced, qr } = await startAndCollect(number, state, missingInstance);
      return qrResponse(state, number, webhookSynced, qr);
    }

    const r = await evolutionFetch(`/instance/logout/${instance}`, 'DELETE');
    if (!r.ok && r.status !== 400 && r.status !== 404) {
      logErr(`DELETE /instance/logout/${instance}`, r);
      return NextResponse.json({ error: `Falha ao desconectar (HTTP ${r.status})` }, { status: 502 });
    }
    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof BusyError) return BUSY_RESPONSE();
    console.error('[ADMIN WHATSAPP ERROR]', 'POST /api/admin/whatsapp:', err);
    return NextResponse.json({ error: 'Falha ao operar a Evolution API' }, { status: 502 });
  }
}
