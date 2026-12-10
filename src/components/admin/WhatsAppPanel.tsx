'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Copy, Loader2, QrCode, RefreshCw, Smartphone, WifiOff } from 'lucide-react';

interface WhatsAppStatus {
  connected: boolean;
  state?: string;
  checkedAt?: string;
  suggestedNumber?: string;
  connectedNumber?: string | null;
  number?: string | null;
  alternateNumber?: string | null;
  qrCodeBase64?: string | null;
  pairingCode?: string | null;
  needsStart?: boolean;
  webhookSynced?: boolean;
  error?: string;
}

const POLL_INTERVAL_MS = 4_000;
const AUTO_RESTART_MIN_GAP_MS = 45_000;
const AUTO_RESTART_MIN_MISSES = 3; // leituras seguidas com a sessão fechada antes de reiniciar
const CODE_ROTATION_SECONDS = 45; // qrTimeout da Evolution

function formatPairingCode(code: string): string {
  const clean = code.replace(/[^A-Za-z0-9]/g, '');
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : code;
}

function formatPhone(digits: string): string {
  const m = digits.match(/^(\d{2})(\d{2})(\d{4,5})(\d{4})$/);
  return m ? `+${m[1]} (${m[2]}) ${m[3]}-${m[4]}` : digits;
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

const STATE_LABEL: Record<string, string> = {
  connecting: 'Aguardando leitura do QR Code / código',
  close: 'Sessão encerrada — gerando novo código',
  missing: 'Instância não encontrada — criando',
};

export const WhatsAppPanel: React.FC = () => {
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phoneInput, setPhoneInput] = useState('');
  const [pairNumber, setPairNumber] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const workingRef = useRef(false);
  const connectedRef = useRef(false);
  const lastStartRef = useRef(0);
  const missesRef = useRef(0);
  const lastCodeRef = useRef<string | null>(null);
  const [codeAge, setCodeAge] = useState(0);

  const redirectIfUnauthorized = (res: Response) => {
    if (res.status === 401 || res.status === 403) {
      window.location.href = '/admin/login?error=403';
      return true;
    }
    return false;
  };

  /** Aplica a resposta ao estado sem apagar um QR/código válido quando a resposta vier vazia. */
  const applyStatus = useCallback((json: WhatsAppStatus) => {
    connectedRef.current = json.connected;
    if (json.pairingCode && json.pairingCode !== lastCodeRef.current) {
      lastCodeRef.current = json.pairingCode;
      setCodeAge(0);
    }
    setStatus((prev) => {
      if (json.connected) return json;
      return {
        ...(prev || {}),
        ...json,
        qrCodeBase64: json.qrCodeBase64 || prev?.qrCodeBase64 || null,
        // o código de pareamento muda a cada rotação do QR: o mais novo sempre vence
        pairingCode: json.pairingCode ?? prev?.pairingCode ?? null,
      };
    });
  }, []);

  /** Ação que mexe na sessão (cria QR novo / código novo). Nunca roda duas ao mesmo tempo. */
  const runStart = useCallback(
    async (url: string, init?: RequestInit, opts?: { initial?: boolean }) => {
      if (workingRef.current) return;
      workingRef.current = true;
      lastStartRef.current = Date.now();
      if (opts?.initial) setLoading(true);
      else setWorking(true);
      try {
        const res = await fetch(url, { cache: 'no-store', ...init });
        if (redirectIfUnauthorized(res)) return;
        const json = (await res.json().catch(() => ({}))) as WhatsAppStatus;
        if (!res.ok) {
          setError(json.error || `Falha ao gerar o código (HTTP ${res.status}).`);
          return;
        }
        setError(null);
        if (json.number) setPairNumber(json.number);
        applyStatus(json);
      } catch {
        setError('O servidor demorou para responder. Toque em "Gerar novo código" para tentar de novo.');
      } finally {
        workingRef.current = false;
        setLoading(false);
        setWorking(false);
      }
    },
    [applyStatus]
  );

  /** Leitura leve (somente cache da Evolution): mantém QR e código sempre atuais, sem derrubar a sessão. */
  const pollQr = useCallback(async () => {
    if (workingRef.current || connectedRef.current) return;
    try {
      const res = await fetch('/api/admin/whatsapp?action=qr', { cache: 'no-store' });
      if (redirectIfUnauthorized(res) || !res.ok) return;
      const json = (await res.json()) as WhatsAppStatus;
      if (json.needsStart) {
        // Sessão caiu (limite de QR atingido, logout...). Só reinicia se continuar fechada por várias
        // leituras seguidas: logo após o iPhone digitar o código a Evolution reconecta sozinha e um
        // reinício aqui derrubaria o pareamento que acabou de funcionar.
        missesRef.current += 1;
        if (
          missesRef.current >= AUTO_RESTART_MIN_MISSES &&
          Date.now() - lastStartRef.current > AUTO_RESTART_MIN_GAP_MS
        ) {
          missesRef.current = 0;
          const url = pairNumber ? null : '/api/admin/whatsapp?action=connect';
          if (url) runStart(url);
          else
            runStart('/api/admin/whatsapp', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'pair', number: pairNumber, exact: true }),
            });
        }
        return;
      }
      missesRef.current = 0;
      applyStatus(json);
    } catch {
      // falha transitória: tenta no próximo ciclo
    }
  }, [applyStatus, pairNumber, runStart]);

  useEffect(() => {
    runStart('/api/admin/whatsapp?action=connect', undefined, { initial: true });
  }, [runStart]);

  useEffect(() => {
    if (status?.connected) return;
    const tick = setInterval(() => setCodeAge((a) => a + 1), 1000);
    return () => clearInterval(tick);
  }, [status?.connected]);

  useEffect(() => {
    if (status?.connected) return;
    const t = setInterval(pollQr, POLL_INTERVAL_MS);
    return () => clearInterval(t);
  }, [status?.connected, pollQr]);

  const requestPairing = (digits: string, exact = false) => {
    setPairNumber(digits);
    setPhoneInput(digits.replace(/^55/, ''));
    runStart('/api/admin/whatsapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pair', number: digits, exact }),
    });
  };

  const handleGeneratePair = () => {
    const digits = phoneInput.replace(/\D/g, '');
    if (digits.length < 10) {
      setError('Digite o número do WhatsApp do iPhone com DDD (ex.: 55 99999-9999).');
      return;
    }
    requestPairing(digits);
  };

  const handleNewQr = () => {
    setPairNumber(null);
    setStatus((prev) => (prev ? { ...prev, pairingCode: null } : prev));
    runStart('/api/admin/whatsapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset' }),
    });
  };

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
        setStatus(null);
        await runStart('/api/admin/whatsapp?action=connect', undefined, { initial: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPairingCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code.replace(/[^A-Za-z0-9]/g, ''));
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      // clipboard bloqueado
    }
  };

  const usedNumber = status?.number || pairNumber;

  return (
    <section aria-labelledby="whatsapp-title">
      <h2 id="whatsapp-title" className="font-serif text-lg text-[#FAF7F5] mb-3 flex items-center gap-2">
        <Smartphone className="w-4 h-4 text-[#D4AF37]" /> Conexão WhatsApp • Concierge IA
      </h2>

      <div className="rounded-2xl border border-[#D4AF37]/25 bg-[#1c191a]/70 p-5">
        {loading && (
          <div className="flex items-center gap-2 text-sm text-[#D5D0CC]">
            <Loader2 className="w-4 h-4 animate-spin" /> Verificando a conexão e preparando o código…
          </div>
        )}

        {!loading && status?.connected && (
          <div className="space-y-4">
            <div className="inline-flex items-center gap-2 px-3 py-2 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-sm font-medium">
              <CheckCircle2 className="w-4 h-4" /> Concierge IA Ativo • WhatsApp Conectado
            </div>
            {status.connectedNumber && (
              <p className="text-xs text-[#D5D0CC]">Número conectado: {formatPhone(status.connectedNumber)}</p>
            )}
            <p className="text-xs text-[#D5D0CC]">Última verificação: {formatTime(status.checkedAt)}</p>
            {status.webhookSynced === false && (
              <p className="text-xs text-amber-300">
                Conectado, mas o recebimento de mensagens não foi confirmado. Se a Dorothy não responder, verifique
                EVOLUTION_WEBHOOK_SECRET e NEXT_PUBLIC_SITE_URL na Vercel.
              </p>
            )}
            <button
              onClick={handleDisconnect}
              disabled={busy}
              className="min-h-[44px] px-3 text-xs text-[#D5D0CC]/70 hover:text-red-300 underline underline-offset-4 disabled:opacity-60"
            >
              {busy ? 'Desconectando…' : 'Desconectar Aparelho'}
            </button>
          </div>
        )}

        {!loading && !status?.connected && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 px-3 py-2 rounded-full bg-amber-500/10 border border-amber-400/30 text-amber-200 text-sm">
                <WifiOff className="w-4 h-4" /> WhatsApp desconectado
              </div>
              <span className="text-[11px] text-[#D4AF37]">
                {(status?.state && STATE_LABEL[status.state]) || 'Código atualizado automaticamente'}
              </span>
            </div>

            {error && <p className="text-sm text-red-300">{error}</p>}

            {/* ---- iPhone / mesmo aparelho: código de 8 dígitos ---- */}
            <div className="rounded-xl bg-[#141213] border border-[#D4AF37]/30 p-4 space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-[#D4AF37] text-center">
                iPhone ou celular único? Conecte pelo código de 8 dígitos
              </p>
              <p className="text-[11px] text-[#D5D0CC]/80 text-center leading-relaxed">
                Não dá para ler um QR Code que está na tela do próprio aparelho. Digite abaixo o número do WhatsApp
                que está no iPhone (confira em WhatsApp → Configurações → toque no seu nome). Número diferente = o
                código é recusado.
              </p>

              <div className="flex gap-2">
                <div className="flex-1 flex items-center rounded-lg border border-[#272425] bg-[#1c191a] px-3">
                  <span className="text-sm text-[#D5D0CC]/70 pr-2">+55</span>
                  <input
                    type="tel"
                    inputMode="numeric"
                    autoComplete="tel-national"
                    placeholder="(DDD) 9XXXX-XXXX"
                    value={phoneInput}
                    onChange={(e) => setPhoneInput(e.target.value)}
                    className="w-full min-h-[44px] bg-transparent text-sm text-[#FAF7F5] outline-none placeholder:text-[#D5D0CC]/40"
                    aria-label="Número do WhatsApp a conectar, com DDD"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleGeneratePair}
                  disabled={working}
                  className="min-h-[44px] px-4 rounded-lg bg-[#D4AF37] text-[#141213] text-xs font-semibold disabled:opacity-60"
                >
                  {working ? 'Gerando…' : 'Gerar código'}
                </button>
              </div>

              {status?.pairingCode ? (
                <div className="space-y-2">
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
                  {usedNumber && (
                    <p className="text-[11px] text-center text-[#D5D0CC]/70">
                      Código gerado para {formatPhone(usedNumber)}. Só vale o código que está na tela e ele troca a cada
                      ~{CODE_ROTATION_SECONDS}s (este está no ar há {codeAge}s). Digite-o logo e, se der erro, toque em
                      &quot;Gerar código&quot; de novo.
                    </p>
                  )}
                </div>
              ) : (
                pairNumber && (
                  <p className="text-xs text-[#D5D0CC]/80 text-center flex items-center justify-center gap-2">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Aguardando a Evolution gerar o código…
                  </p>
                )
              )}

              {status?.alternateNumber && pairNumber && (
                <button
                  type="button"
                  onClick={() => requestPairing(status.alternateNumber!, true)}
                  disabled={working}
                  className="w-full min-h-[40px] rounded-lg border border-[#272425] text-[11px] text-[#D5D0CC] hover:border-[#D4AF37]/40 disabled:opacity-60"
                >
                  Não aceitou? Tentar o outro formato: {formatPhone(status.alternateNumber)}
                </button>
              )}

              <ol className="text-[11px] text-[#D5D0CC]/80 leading-relaxed list-decimal pl-4 space-y-0.5 text-left">
                <li>No iPhone, abra o WhatsApp (atualizado) → Configurações → Aparelhos conectados.</li>
                <li>Toque em Conectar um aparelho (confirme com Face ID/senha).</li>
                <li>Na parte de baixo, toque em &quot;Conectar com número de telefone&quot;.</li>
                <li>Digite o código de 8 caracteres exatamente como aparece acima.</li>
              </ol>
            </div>

            {/* ---- QR Code (quando o painel está aberto em outro aparelho) ---- */}
            {status?.qrCodeBase64 ? (
              <div className="flex flex-col items-center">
                <div className="bg-white p-3 rounded-2xl relative">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={status.qrCodeBase64}
                    alt="QR Code para parear o WhatsApp"
                    className={`w-60 h-60 sm:w-64 sm:h-64 transition-opacity ${working ? 'opacity-40' : 'opacity-100'}`}
                  />
                  {working && (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <Loader2 className="w-8 h-8 animate-spin text-[#141213]" />
                    </div>
                  )}
                </div>
                <p className="text-xs text-[#D5D0CC] mt-3 text-center">
                  Painel aberto em computador ou outro aparelho? Leia o QR Code: WhatsApp → Aparelhos conectados →
                  Conectar um aparelho. O QR se renova sozinho.
                </p>
              </div>
            ) : (
              <p className="text-sm text-[#D5D0CC] flex items-center gap-2">
                <QrCode className="w-4 h-4" /> Gerando o QR Code… se não aparecer em alguns segundos, toque em
                &quot;Gerar novo código&quot;.
              </p>
            )}

            <button
              onClick={handleNewQr}
              disabled={working}
              className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl border border-[#D4AF37]/50 text-[#D4AF37] text-sm font-semibold disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${working ? 'animate-spin' : ''}`} />
              <span>{working ? 'Gerando…' : 'Gerar novo código (recomeçar)'}</span>
            </button>
            <p className="text-[11px] text-center text-[#D5D0CC]/60">
              Atualização automática a cada 4s • Última checagem: {formatTime(status?.checkedAt)}
            </p>
          </div>
        )}
      </div>
    </section>
  );
};
