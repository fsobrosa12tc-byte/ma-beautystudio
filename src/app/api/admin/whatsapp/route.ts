import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/admin-auth';
import { STUDIO_CONFIG } from '@/lib/constants';

export const dynamic = 'force-dynamic';

const DEFAULT_SITE_URL = 'https://ma-beautystudio-theta.vercel.app';

function getOfficialPhone(requestedNumber?: string | null): string {
  const requestedDigits = (requestedNumber || '').replace(/\D/g, '');
  if (requestedDigits.length >= 12 && requestedDigits.length <= 13) {
    return requestedDigits;
  }
  const raw =
    process.env.OWNER_WHATSAPP_NUMBER ||
    process.env.OWNER_PHONE_NUMBER ||
    process.env.NEXT_PUBLIC_WHATSAPP_NUMBER ||
    STUDIO_CONFIG.whatsappNumber ||
    '5555999289056';
  return raw.replace(/\D/g, '') || '5555999289056';
}

function getWebhookConfig() {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || DEFAULT_SITE_URL).trim().replace(/\/$/, '');
  const url = `${siteUrl}/api/webhooks/evolution`;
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

function evolutionConfig() {
  const rawUrl = (process.env.EVOLUTION_API_URL || '').trim().replace(/\/$/, '');
  const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instanceName = (process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty').trim();
  const instance = encodeURIComponent(instanceName);
  return { baseUrl, apiKey, instanceName, instance, configured: Boolean(rawUrl && apiKey) };
}

async function evolutionFetch(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: unknown) {
  const { baseUrl, apiKey } = evolutionConfig();
  const headers: Record<string, string> = { apikey: apiKey };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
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

async function getState(): Promise<{ state: string; missingInstance: boolean }> {
  const { instance } = evolutionConfig();
  const r = await evolutionFetch(`/instance/connectionState/${instance}`);
  if (!r.ok) {
    console.error('[ADMIN WHATSAPP ERROR]', `GET /instance/connectionState/${instance} HTTP ${r.status}`, r.json || r.rawText);
    if (r.status === 404) {
      return { state: 'missing', missingInstance: true };
    }
    throw new Error(`connectionState HTTP ${r.status}`);
  }
  return {
    state: r.json?.instance?.state || r.json?.state || 'unknown',
    missingInstance: false,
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
    if (current.ok && isWebhookMatching(current.json, url)) {
      return true;
    }

    let setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', payload);
    if (!setRes.ok && setRes.status === 400) {
      setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', { webhook: payload });
    }

    if (!setRes.ok) {
      console.error('[ADMIN WHATSAPP ERROR]', `POST /webhook/set/${instance} HTTP ${setRes.status}`, setRes.json || setRes.rawText);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[ADMIN WHATSAPP ERROR]', 'ensureEvolutionWebhookConfigured', err);
    return false;
  }
}

/**
 * Reset limpo da instância antes de gerar um novo QR Code:
 * 1) DELETE /instance/logout (ignora 400/404 se já deslogada)
 * 2) POST /instance/restart (fallback PUT se necessário; ou cria instância se 404)
 * 3) Garante webhook /api/webhooks/evolution com MESSAGES_UPSERT
 */
async function resetInstanceForFreshQr(missingInstance: boolean): Promise<void> {
  const { instance, instanceName } = evolutionConfig();
  const { payload: webhookPayload } = getWebhookConfig();

  if (missingInstance) {
    const createRes = await evolutionFetch('/instance/create', 'POST', {
      instanceName,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
      webhook: webhookPayload,
    });
    if (!createRes.ok) {
      console.error('[ADMIN WHATSAPP ERROR]', `POST /instance/create HTTP ${createRes.status}`, createRes.json || createRes.rawText);
    }
    return;
  }

  const logoutRes = await evolutionFetch(`/instance/logout/${instance}`, 'DELETE');
  if (!logoutRes.ok && logoutRes.status !== 400 && logoutRes.status !== 404) {
    console.error('[ADMIN WHATSAPP ERROR]', `DELETE /instance/logout/${instance} HTTP ${logoutRes.status}`, logoutRes.json || logoutRes.rawText);
  }

  let restartRes = await evolutionFetch(`/instance/restart/${instance}`, 'POST');
  if (!restartRes.ok && (restartRes.status === 404 || restartRes.status === 405)) {
    restartRes = await evolutionFetch(`/instance/restart/${instance}`, 'PUT');
  }
  if (!restartRes.ok && restartRes.status !== 404) {
    console.error('[ADMIN WHATSAPP ERROR]', `POST /instance/restart/${instance} HTTP ${restartRes.status}`, restartRes.json || restartRes.rawText);
  }
}

async function fetchConnectQrAndPairing(instance: string, targetNumber: string) {
  const connectPath = `/instance/connect/${instance}?number=${encodeURIComponent(targetNumber)}`;

  const connect = await evolutionFetch(connectPath);
  if (!connect.ok) {
    console.error('[ADMIN WHATSAPP ERROR]', `GET ${connectPath} HTTP ${connect.status}`, connect.json || connect.rawText);
    return {
      ok: false as const,
      status: connect.status,
      qrCodeBase64: null as string | null,
      pairingCode: null as string | null,
    };
  }

  let base64: string | undefined = connect.json?.base64 || connect.json?.qrcode?.base64;
  const pairingCode: string | null = connect.json?.pairingCode || connect.json?.qrcode?.pairingCode || null;

  // Caso ?number= retorne apenas pairingCode sem base64, busca também o QR Code limpo
  if (!base64) {
    const qrOnly = await evolutionFetch(`/instance/connect/${instance}`);
    if (qrOnly.ok) {
      base64 = qrOnly.json?.base64 || qrOnly.json?.qrcode?.base64;
    } else {
      console.error('[ADMIN WHATSAPP ERROR]', `GET /instance/connect/${instance} HTTP ${qrOnly.status}`, qrOnly.json || qrOnly.rawText);
    }
  }

  const qrCodeBase64 = base64
    ? base64.startsWith('data:')
      ? base64
      : `data:image/png;base64,${base64}`
    : null;

  return {
    ok: true as const,
    status: connect.status,
    qrCodeBase64,
    pairingCode,
  };
}

/**
 * GET /api/admin/whatsapp
 *  - ?action=status (ou ?poll=1): consulta SOMENTE connectionState (nunca chama /instance/connect).
 *  - ?action=connect (ou padrão): se desconectado, faz reset limpo + /instance/connect?number=...
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { instance, configured } = evolutionConfig();
  if (!configured) {
    return NextResponse.json({ error: 'Evolution API não configurada no servidor' }, { status: 500 });
  }

  const actionParam = req.nextUrl.searchParams.get('action');
  const isStatusOnly = actionParam === 'status' || req.nextUrl.searchParams.get('poll') === '1';
  const forceReset = req.nextUrl.searchParams.get('reset') === '1';
  const officialNumber = getOfficialPhone(req.nextUrl.searchParams.get('number'));

  try {
    const { state, missingInstance } = await getState();
    const checkedAt = new Date().toISOString();

    if (isStatusOnly) {
      return NextResponse.json({
        connected: state === 'open',
        state,
        checkedAt,
        officialNumber,
      });
    }

    if (state === 'open' && !forceReset) {
      const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
      return NextResponse.json({
        connected: true,
        state,
        checkedAt,
        webhookSynced,
        officialNumber,
      });
    }

    // Reset limpo da instância (logout + restart + webhook) antes de gerar novo QR Code / Pairing Code
    await resetInstanceForFreshQr(missingInstance);
    const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
    const connectData = await fetchConnectQrAndPairing(instance, officialNumber);

    if (!connectData.ok) {
      return NextResponse.json(
        {
          connected: false,
          state,
          checkedAt,
          webhookSynced,
          officialNumber,
          error: `Falha ao gerar QR Code (HTTP ${connectData.status})`,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      connected: false,
      state,
      checkedAt,
      webhookSynced,
      officialNumber,
      qrCodeBase64: connectData.qrCodeBase64,
      pairingCode: connectData.pairingCode,
    });
  } catch (err: any) {
    console.error('[ADMIN WHATSAPP ERROR]', 'GET /api/admin/whatsapp:', err);
    return NextResponse.json({ error: 'Falha ao consultar a Evolution API' }, { status: 502 });
  }
}

/**
 * POST /api/admin/whatsapp
 * Suporta:
 * - { action: "reset" | "connect" }: verifica connectionState; se != 'open', faz logout/restart/webhook e retorna novo QR + pairingCode.
 * - { action: "logout" } (padrão sem body): desconecta o aparelho atual.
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
  const officialNumber = getOfficialPhone(body?.number);

  try {
    if (action === 'reset' || action === 'connect') {
      const { state, missingInstance } = await getState();
      const checkedAt = new Date().toISOString();

      if (state === 'open' && action === 'connect') {
        const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
        return NextResponse.json({ connected: true, state, checkedAt, webhookSynced, officialNumber });
      }

      await resetInstanceForFreshQr(missingInstance);
      const webhookSynced = await ensureEvolutionWebhookConfigured(instance);
      const connectData = await fetchConnectQrAndPairing(instance, officialNumber);

      if (!connectData.ok) {
        return NextResponse.json(
          {
            connected: false,
            state,
            checkedAt,
            webhookSynced,
            officialNumber,
            error: `Falha ao gerar QR Code após reset (HTTP ${connectData.status})`,
          },
          { status: 502 }
        );
      }

      return NextResponse.json({
        connected: false,
        state,
        checkedAt,
        webhookSynced,
        officialNumber,
        qrCodeBase64: connectData.qrCodeBase64,
        pairingCode: connectData.pairingCode,
      });
    }

    const r = await evolutionFetch(`/instance/logout/${instance}`, 'DELETE');
    if (!r.ok && r.status !== 400 && r.status !== 404) {
      console.error('[ADMIN WHATSAPP ERROR]', `DELETE /instance/logout/${instance} HTTP ${r.status}`, r.json || r.rawText);
      return NextResponse.json({ error: `Falha ao desconectar (HTTP ${r.status})` }, { status: 502 });
    }
    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('[ADMIN WHATSAPP ERROR]', 'POST /api/admin/whatsapp:', err);
    return NextResponse.json({ error: 'Falha ao operar a Evolution API' }, { status: 502 });
  }
}
