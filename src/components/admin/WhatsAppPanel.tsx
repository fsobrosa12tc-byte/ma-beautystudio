'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Copy, Loader2, QrCode, RefreshCw, Smartphone, WifiOff } from 'lucide-react';

interface WhatsAppStatus {
  connected: boolean;
  state?: string;
  checkedAt?: string;
  officialNumber?: string;
  qrCodeBase64?: string | null;
  pairingCode?: string | null;
  error?: string;
}

const POLL_INTERVAL_MS = 5_000;
const CODE_VALIDITY_SECONDS = 60;
const PHONE_13_DIGITS = '5555999289056';
const PHONE_12_DIGITS = '555599289056';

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
  const [generating, setGenerating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [validityLeft, setValidityLeft] = useState(CODE_VALIDITY_SECONDS);
  const [selectedNumber, setSelectedNumber] = useState<string>(PHONE_13_DIGITS);
  const [copiedCode, setCopiedCode] = useState(false);
  const connectedRef = useRef(false);
  const generatingRef = useRef(false);

  /** Consulta somente o estado da conexão (?action=status), sem chamar /instance/connect. */
  const pollStatusOnly = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/whatsapp?action=status', { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        window.location.href = '/admin/login?error=403';
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as WhatsAppStatus;
      connectedRef.current = json.connected;
      if (json.connected) {
        setStatus(json);
        setError(null);
      } else {
        // Mantém intactos o QR Code e o Pairing Code atuais
        setStatus((prev) => (prev ? { ...prev, checkedAt: json.checkedAt, state: json.state } : json));
      }
    } catch {
      // ignora erro transitório no poll em segundo plano
    }
  }, []);

  /** Gera novo QR Code + Pairing Code (?action=connect) apenas na abertura ou clique manual. */
  const generateCode = useCallback(async (targetNumber: string, isInitial = false) => {
    if (generatingRef.current) return;
    generatingRef.current = true;
    if (isInitial) setLoading(true);
    else setGenerating(true);

    try {
      const res = await fetch(`/api/admin/whatsapp?action=connect&number=${encodeURIComponent(targetNumber)}`, {
        cache: 'no-store',
      });
      if (res.status === 401 || res.status === 403) {
        window.location.href = '/admin/login?error=403';
        return;
      }
      const json = (await res.json()) as WhatsAppStatus;
      if (!res.ok) {
        setError(json.error || 'Falha ao gerar código de pareamento.');
        return;
      }
      setError(null);
      connectedRef.current = json.connected;
      setStatus(json);
      if (!json.connected) {
        setValidityLeft(CODE_VALIDITY_SECONDS);
      }
    } catch {
      setError('Não foi possível falar com o servidor.');
    } finally {
      generatingRef.current = false;
      if (isInitial) setLoading(false);
      else setGenerating(false);
    }
  }, []);

  useEffect(() => {
    generateCode(PHONE_13_DIGITS, true);
  }, [generateCode]);

  // Enquanto desconectado:
  // - Polling leve a cada 5s chamando APENAS ?action=status (nunca invalida QR/Pairing Code)
  // - Contador informativo de validade de 60s (sem regenerar sozinho)
  useEffect(() => {
    if (status?.connected) return;

    const pollTimer = setInterval(() => {
      if (!connectedRef.current && !generatingRef.current) {
        pollStatusOnly();
      }
    }, POLL_INTERVAL_MS);

    const countdownTimer = setInterval(() => {
      if (connectedRef.current) return;
      setValidityLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);

    return () => {
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
    };
  }, [status?.connected, pollStatusOnly]);

  useEffect(() => {
    if (status?.connected) connectedRef.current = true;
  }, [status?.connected]);

  const handleDisconnect = async () => {
    if (!window.confirm('Desconectar o aparelho? O Concierge IA ficará inativo até um novo pareamento.')) return;
    setBusy(true);
    try {
      const res = await fetch('/api/admin/whatsapp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'logout' }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        setError(json.error || 'Falha ao desconectar.');
      } else {
        connectedRef.current = false;
        await generateCode(selectedNumber, true);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchFormat = (numberFormat: string) => {
    setSelectedNumber(numberFormat);
    generateCode(numberFormat, false);
  };

  const handleCopyPairingCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code.replace(/[^A-Za-z0-9]/g, ''));
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      // ignora se clipboard estiver bloqueado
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
            <Loader2 className="w-4 h-4 animate-spin" /> Preparando instância e gerando código de pareamento…
          </div>
        )}

        {!loading && error && (
          <div className="space-y-3">
            <p className="text-sm text-red-300">{error}</p>
            <button
              onClick={() => generateCode(selectedNumber, false)}
              className="min-h-[44px] px-4 rounded-xl border border-[#D4AF37]/40 text-xs text-[#D4AF37]"
            >
              Gerar Novo Código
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 px-3 py-2 rounded-full bg-amber-500/10 border border-amber-400/30 text-amber-200 text-sm">
                <WifiOff className="w-4 h-4" /> WhatsApp desconectado
              </div>
              <span className="text-xs text-[#D4AF37] font-medium tabular-nums">
                {validityLeft > 0 ? `Código válido por ${validityLeft}s` : 'Código expirado — gere um novo'}
              </span>
            </div>

            {status.qrCodeBase64 ? (
              <div className="flex flex-col items-center">
                <div className="bg-white p-3 rounded-2xl relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={status.qrCodeBase64}
                    alt="QR Code para parear o WhatsApp"
                    className={`w-60 h-60 sm:w-64 sm:h-64 transition-opacity ${generating ? 'opacity-40' : 'opacity-100'}`}
                  />
                  {generating && (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <Loader2 className="w-8 h-8 animate-spin text-[#141213]" />
                    </div>
                  )}
                </div>
                <p className="text-xs text-[#D5D0CC] mt-3 text-center">
                  WhatsApp → Aparelhos conectados → Conectar um aparelho
                </p>
              </div>
            ) : (
              <p className="text-sm text-[#D5D0CC] flex items-center gap-2">
                <QrCode className="w-4 h-4" /> QR Code indisponível no momento. Toque em &quot;Gerar Novo Código&quot;.
              </p>
            )}

            <div className="rounded-xl bg-[#141213] border border-[#D4AF37]/30 p-4 text-center space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-[#D4AF37]">
                Usando iPhone? Conecte pelo Código de 8 Dígitos
              </p>

              {/* Seletor 13 dígitos vs 12 dígitos (sem o 9º dígito extra) */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={generating}
                  onClick={() => handleSwitchFormat(PHONE_13_DIGITS)}
                  className={`min-h-[40px] rounded-lg text-[11px] font-medium border transition ${
                    selectedNumber === PHONE_13_DIGITS
                      ? 'bg-[#D4AF37]/15 border-[#D4AF37] text-[#D4AF37]'
                      : 'bg-[#1c191a] border-[#272425] text-[#D5D0CC]'
                  }`}
                >
                  13 dígitos ({PHONE_13_DIGITS})
                </button>
                <button
                  type="button"
                  disabled={generating}
                  onClick={() => handleSwitchFormat(PHONE_12_DIGITS)}
                  className={`min-h-[40px] rounded-lg text-[11px] font-medium border transition ${
                    selectedNumber === PHONE_12_DIGITS
                      ? 'bg-[#D4AF37]/15 border-[#D4AF37] text-[#D4AF37]'
                      : 'bg-[#1c191a] border-[#272425] text-[#D5D0CC]'
                  }`}
                >
                  12 dígitos ({PHONE_12_DIGITS})
                </button>
              </div>

              {status.pairingCode ? (
                <div className="flex items-center justify-center gap-3 py-1">
                  <p className="font-mono text-3xl sm:text-4xl font-bold tracking-[0.22em] text-[#FAF7F5]">
                    {formatPairingCode(status.pairingCode)}
                  </p>
                  <button
                    type="button"
                    onClick={() => handleCopyPairingCode(status.pairingCode!)}
                    className="p-2.5 rounded-lg border border-[#272425] text-[#D5D0CC] hover:text-[#D4AF37] hover:border-[#D4AF37]/40 transition"
                    aria-label="Copiar código de pareamento"
                  >
                    {copiedCode ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                  </button>
                </div>
              ) : (
                <p className="text-xs text-[#D5D0CC]/80 py-1">
                  Código ainda não gerado para este formato. Toque em &quot;Gerar Novo Código&quot; ou teste o formato de 12 dígitos.
                </p>
              )}

              <p className="text-[11px] text-[#D5D0CC]/80 leading-relaxed">
                No iPhone: WhatsApp → Configurações → Aparelhos conectados → Conectar um aparelho → toque em &apos;Conectar com número de telefone&apos; na parte inferior e digite este código.
              </p>
            </div>

            <button
              onClick={() => generateCode(selectedNumber, false)}
              disabled={generating}
              className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#D4AF37] text-[#141213] text-sm font-semibold disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${generating ? 'animate-spin' : ''}`} />
              <span>{generating ? 'Gerando Novo Código…' : 'Gerar Novo Código'}</span>
            </button>
            <p className="text-[11px] text-center text-[#D5D0CC]/60">
              Verificação de status a cada 5s (sem invalidar o código) • Última checagem: {formatTime(status.checkedAt)}
            </p>
          </div>
        )}
      </div>
    </section>
  );
};
