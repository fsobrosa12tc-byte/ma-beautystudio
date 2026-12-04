import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';

function evolutionConfig() {
  const rawUrl = (process.env.EVOLUTION_API_URL || '').trim().replace(/\/$/, '');
  const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const apiKey = (process.env.EVOLUTION_API_KEY || '').trim();
  const instance = encodeURIComponent((process.env.EVOLUTION_INSTANCE_NAME || 'ma-studio-beauty').trim());
  return { baseUrl, apiKey, instance, configured: Boolean(rawUrl && apiKey) };
}

async function evolutionFetch(path: string, method: 'GET' | 'DELETE' = 'GET') {
  const { baseUrl, apiKey } = evolutionConfig();
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { apikey: apiKey },
    cache: 'no-store',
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

/**
 * GET /api/admin/whatsapp
 *  - padrão: consulta o estado; se desconectado, gera QR Code + código de pareamento.
 *  - ?poll=1: apenas consulta o estado (não gera novo QR, para não invalidar o QR em leitura).
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { instance, configured } = evolutionConfig();
  if (!configured) {
    return NextResponse.json({ error: 'Evolution API não configurada no servidor' }, { status: 500 });
  }

  try {
    const state = await getState();
    const checkedAt = new Date().toISOString();

    if (state === 'open') {
      return NextResponse.json({ connected: true, state, checkedAt });
    }

    if (req.nextUrl.searchParams.get('poll') === '1') {
      return NextResponse.json({ connected: false, state, checkedAt });
    }

    const connect = await evolutionFetch(`/instance/connect/${instance}`);
    if (!connect.ok) {
      return NextResponse.json(
        { connected: false, state, checkedAt, error: `Falha ao gerar QR Code (HTTP ${connect.status})` },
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
