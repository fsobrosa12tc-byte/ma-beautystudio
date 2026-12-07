import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';

const WEBHOOK_BASE_URL = (
  process.env.EVOLUTION_WEBHOOK_PUBLIC_URL || 'https://ma-beautystudio-theta.vercel.app/api/webhooks/evolution'
).trim();

/**
 * URL que a Evolution API deve chamar. Se EVOLUTION_WEBHOOK_SECRET estiver definido, o segredo vai na URL
 * (?secret=...). Antes esta rota gravava SEMPRE a URL sem segredo e desfazia a proteção do webhook toda
 * vez que o painel /admin consultava o status (e, com o segredo ativo, o bot ficava sem receber mensagens).
 */
function buildWebhookUrl(): string {
  const secret = (process.env.EVOLUTION_WEBHOOK_SECRET || '').trim();
  if (!secret) return WEBHOOK_BASE_URL;
  const url = new URL(WEBHOOK_BASE_URL);
  url.searchParams.set('secret', secret);
  return url.toString();
}

function buildWebhookConfig() {
  return {
    enabled: true,
    url: buildWebhookUrl(),
    webhookByEvents: false,
    // O webhook não usa o base64 que vem no payload (o áudio é baixado à parte); ligado, cada foto/áudio
    // inflava a requisição e podia estourar o limite de 4,5 MB da Vercel.
    webhookBase64: false,
    events: ['MESSAGES_UPSERT'],
  };
}

function evolutionConfig() {
  const rawUrl = (process.env.EVOLUTION_API_URL || '').trim().replace(/\/$/, '');
  const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instance = encodeURIComponent((process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty').trim());
  return { baseUrl, apiKey, instance, configured: Boolean(rawUrl && apiKey) };
}

async function evolutionFetch(path: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: unknown) {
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
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // resposta não-JSON
  }
  return { ok: res.ok, status: res.status, json };
}

async function getState(): Promise<string> {
  const { instance } = evolutionConfig();
  const r = await evolutionFetch(`/instance/connectionState/${instance}`);
  if (!r.ok) throw new Error(`connectionState HTTP ${r.status}`);
  return r.json?.instance?.state || r.json?.state || 'unknown';
}

function isWebhookMatching(raw: any): boolean {
  const cfg = raw?.webhook ?? raw;
  if (!cfg || typeof cfg !== 'object') return false;
  const events: unknown[] = Array.isArray(cfg.events) ? cfg.events : [];
  const byEvents = cfg.webhookByEvents ?? cfg.webhook_by_events;
  const base64 = cfg.webhookBase64 ?? cfg.webhook_base64;
  return (
    cfg.enabled === true &&
    cfg.url === buildWebhookUrl() &&
    byEvents === false &&
    !base64 &&
    events.length === 1 &&
    events[0] === 'MESSAGES_UPSERT'
  );
}

/**
 * Verifica e sincroniza automaticamente o webhook oficial da instância na Evolution API
 * sempre que o painel /admin consulta o status ou gera o QR Code.
 */
async function ensureEvolutionWebhookConfigured(instance: string): Promise<boolean> {
  try {
    const current = await evolutionFetch(`/webhook/find/${instance}`);
    if (current.ok && isWebhookMatching(current.json)) {
      return true;
    }

    const webhookConfig = buildWebhookConfig();
    let setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', webhookConfig);
    // Algumas versões da Evolution API v2 encapsulam o payload em `{ webhook: { ... } }`
    if (!setRes.ok && setRes.status === 400) {
      setRes = await evolutionFetch(`/webhook/set/${instance}`, 'POST', {
        webhook: webhookConfig,
      });
    }

    if (!setRes.ok) {
      console.warn(`Falha ao sincronizar webhook Evolution (HTTP ${setRes.status}):`, setRes.json);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('Erro ao verificar/sincronizar webhook Evolution:', err);
    return false;
  }
}

/**
 * GET /api/admin/whatsapp
 *  - padrão: consulta o estado e sincroniza o webhook; se desconectado, gera QR Code + código de pareamento.
 *  - ?poll=1: apenas consulta o estado e garante o webhook (não gera novo QR).
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { instance, configured } = evolutionConfig();
  if (!configured) {
    return NextResponse.json({ error: 'Evolution API não configurada no servidor' }, { status: 500 });
  }

  try {
    const [state, webhookSynced] = await Promise.all([
      getState(),
      ensureEvolutionWebhookConfigured(instance),
    ]);
    const checkedAt = new Date().toISOString();

    if (state === 'open') {
      return NextResponse.json({ connected: true, state, checkedAt, webhookSynced });
    }

    if (req.nextUrl.searchParams.get('poll') === '1') {
      return NextResponse.json({ connected: false, state, checkedAt, webhookSynced });
    }

    const connect = await evolutionFetch(`/instance/connect/${instance}`);
    if (!connect.ok) {
      return NextResponse.json(
        { connected: false, state, checkedAt, webhookSynced, error: `Falha ao gerar QR Code (HTTP ${connect.status})` },
        { status: 502 }
      );
    }

    const base64: string | undefined = connect.json?.base64 || connect.json?.qrcode?.base64;
    const qrCodeBase64 = base64
      ? base64.startsWith('data:')
        ? base64
        : `data:image/png;base64,${base64}`
      : null;

    return NextResponse.json({
      connected: false,
      state,
      checkedAt,
      webhookSynced,
      qrCodeBase64,
      pairingCode: connect.json?.pairingCode || connect.json?.qrcode?.pairingCode || null,
    });
  } catch (err: any) {
    console.error('Erro /api/admin/whatsapp GET:', err);
    return NextResponse.json({ error: 'Falha ao consultar a Evolution API' }, { status: 502 });
  }
}

/** POST /api/admin/whatsapp — desconecta o aparelho (logout) para gerar novo QR Code. */
export async function POST() {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { instance, configured } = evolutionConfig();
  if (!configured) {
    return NextResponse.json({ error: 'Evolution API não configurada no servidor' }, { status: 500 });
  }

  try {
    const r = await evolutionFetch(`/instance/logout/${instance}`, 'DELETE');
    if (!r.ok) {
      return NextResponse.json({ error: `Falha ao desconectar (HTTP ${r.status})` }, { status: 502 });
    }
    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('Erro /api/admin/whatsapp POST:', err);
    return NextResponse.json({ error: 'Falha ao desconectar na Evolution API' }, { status: 502 });
  }
}
