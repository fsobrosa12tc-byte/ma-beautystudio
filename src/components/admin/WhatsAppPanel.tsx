'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, QrCode, RefreshCw, Smartphone, WifiOff } from 'lucide-react';

interface WhatsAppStatus {
  connected: boolean;
  state?: string;
  checkedAt?: string;
  qrCodeBase64?: string | null;
  pairingCode?: string | null;
  error?: string;
}

function formatPairingCode(code: string): string {
  const clean = code.replace(/[^A-Za-z0-9]/g, '');
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : code;
}

function formatTime(iso?: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'America/Sao_Paulo',
  });
}

export const WhatsAppPanel: React.FC = () => {
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connectedRef = useRef(false);

  const load = useCallback(async (poll = false) => {
    if (!poll) setLoading(true);
    try {
      const res = await fetch(`/api/admin/whatsapp${poll ? '?poll=1' : ''}`, { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        window.location.href = '/admin/login?error=403';
        return;
      }
      const json = (await res.json()) as WhatsAppStatus;
      if (!res.ok) {
        setError(json.error || 'Falha ao consultar o WhatsApp.');
        return;
      }
      setError(null);
      connectedRef.current = json.connected;
      if (poll && !json.connected) {
        // Mantém o QR atual; só atualiza o horário da última verificação
        setStatus((prev) => (prev ? { ...prev, checkedAt: json.checkedAt, state: json.state } : json));
      } else {
        setStatus(json);
        if (poll && json.connected) setStatus(json);
      }
    } catch {
      setError('Não foi possível falar com o servidor.');
    } finally {
      if (!poll) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(false);
  }, [load]);

  // Enquanto desconectado, verifica o estado a cada 8s (sem gerar novo QR)
  useEffect(() => {
    const timer = setInterval(() => {
      if (!connectedRef.current) load(true);
    }, 8000);
    return () => clearInterval(timer);
  }, [load]);

  // Se o poll detectar conexão, recarrega o estado final
  useEffect(() => {
    if (status?.connected) connectedRef.current = true;
  }, [status]);

  const handleDisconnect = async () => {
    if (!window.confirm('Desconectar o aparelho? O Concierge IA ficará inativo até um novo pareamento.')) return;
    setBusy(true);
    try {
      const res = await fetch('/api/admin/whatsapp', { method: 'POST' });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        setError(json.error || 'Falha ao desconectar.');
      } else {
        connectedRef.current = false;
        await load(false);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="whatsapp-title">
      <h2 id="whatsapp-title" className="font-serif text-lg text-[#FAF7F5] mb-3 flex items-center gap-2">
        <Smartphone className="w-4 h-4 text-[#D4AF37]" /> Conexão WhatsApp • Concierge IA
      </h2>

      <div className="rounded-2xl border border-[#D4AF37]/25 bg-[#1c191a]/70 p-5">
        {loading && (
          <div className="flex items-center gap-2 text-sm text-[#D5D0CC]">
            <Loader2 className="w-4 h-4 animate-spin" /> Verificando conexão…
          </div>
        )}

        {!loading && error && (
          <div className="space-y-3">
            <p className="text-sm text-red-300">{error}</p>
            <button
              onClick={() => load(false)}
              className="min-h-[44px] px-4 rounded-xl border border-[#D4AF37]/40 text-xs text-[#D4AF37]"
            >
              Tentar novamente
            </button>
          </div>
        )}

        {!loading && !error && status?.connected && (
          <div className="space-y-4">
            <div className="inline-flex items-center gap-2 px-3 py-2 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-sm font-medium">
              <CheckCircle2 className="w-4 h-4" /> Concierge IA Ativo • WhatsApp Conectado
            </div>
            <p className="text-xs text-[#D5D0CC]">Última verificação: {formatTime(status.checkedAt)}</p>
            <button
              onClick={handleDisconnect}
              disabled={busy}
              className="min-h-[44px] px-3 text-xs text-[#D5D0CC]/70 hover:text-red-300 underline underline-offset-4 disabled:opacity-60"
            >
              {busy ? 'Desconectando…' : 'Desconectar Aparelho'}
            </button>
          </div>
        )}

        {!loading && !error && status && !status.connected && (
          <div className="space-y-5">
            <div className="inline-flex items-center gap-2 px-3 py-2 rounded-full bg-amber-500/10 border border-amber-400/30 text-amber-200 text-sm">
              <WifiOff className="w-4 h-4" /> WhatsApp desconectado
            </div>

            {status.qrCodeBase64 ? (
              <div className="flex flex-col items-center">
                <div className="bg-white p-3 rounded-2xl">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={status.qrCodeBase64} alt="QR Code para parear o WhatsApp" className="w-60 h-60 sm:w-64 sm:h-64" />
                </div>
                <p className="text-xs text-[#D5D0CC] mt-3 text-center">
                  WhatsApp → Aparelhos conectados → Conectar um aparelho
                </p>
              </div>
            ) : (
              <p className="text-sm text-[#D5D0CC] flex items-center gap-2">
                <QrCode className="w-4 h-4" /> QR Code indisponível no momento. Toque em &quot;Gerar Novo QR Code&quot;.
              </p>
            )}

            {status.pairingCode && (
              <div className="rounded-xl bg-[#141213] border border-[#272425] p-4 text-center">
                <p className="text-[11px] uppercase tracking-widest text-[#C08478] mb-1">
                  Pelo próprio iPhone: use o código de pareamento
                </p>
                <p className="font-mono text-2xl tracking-[0.25em] text-[#D4AF37]">
                  {formatPairingCode(status.pairingCode)}
                </p>
                <p className="text-[11px] text-[#D5D0CC]/70 mt-2">
                  Em &quot;Conectar um aparelho&quot; escolha &quot;Conectar com número de telefone&quot;.
                </p>
              </div>
            )}

            <button
              onClick={() => load(false)}
              className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#D4AF37] text-[#141213] text-sm font-semibold"
            >
              <RefreshCw className="w-4 h-4" /> Gerar Novo QR Code
            </button>
            <p className="text-[11px] text-center text-[#D5D0CC]/60">
              Última verificação: {formatTime(status.checkedAt)}
            </p>
          </div>
        )}
      </div>
    </section>
  );
};
