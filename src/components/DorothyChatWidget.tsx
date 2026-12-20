'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ExternalLink, MessageCircleHeart, Send, Sparkles, Trash2, X } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

interface StoredChatState {
  messages: ChatMessage[];
  clientPhone: string | null;
  updatedAt: number;
}

const STORAGE_KEY = 'ma_studio_dorothy_chat_v2';
/** Versão antiga, que guardava no navegador o nome vindo do cadastro. */
const OLD_STORAGE_KEY = 'ma_studio_dorothy_chat_v1';
const MAX_CHARS = 1000;
const INACTIVITY_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas de inatividade

const WELCOME_MESSAGE: ChatMessage = {
  id: 'welcome',
  role: 'assistant',
  content:
    'Olá! Eu sou a Dorothy, concierge do MA Studio Beauty ✨\nComo posso ajudar você hoje? Se quiser agendar, me diga seu nome completo e WhatsApp com DDD.',
};

const CONNECTION_ERROR =
  'Tive uma rápida instabilidade de conexão aqui no site. Pode tentar enviar novamente em alguns segundos? 💕';

const QUICK_SUGGESTIONS = [
  'Quero agendar um horário',
  'Ver serviços e valores',
];

const whatsappUrl = (text: string) => `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(text)}`;

/** Mostra como link clicável os endereços que aparecem nas respostas. */
function renderWithLinks(text: string): React.ReactNode[] {
  return text.split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
    i % 2 === 1 ? (
      <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="underline text-[#D4AF37] break-all">
        {part.replace(/^https?:\/\//, '')}
      </a>
    ) : (
      part
    )
  );
}

export function openDorothyChat(initialMessage?: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('open-dorothy-chat', {
      detail: { initialMessage },
    })
  );
}

export const DorothyChatWidget: React.FC = () => {
  const pathname = usePathname();
  const isAdmin = pathname?.startsWith('/admin');

  const [isOpen, setIsOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MESSAGE]);
  const [clientPhone, setClientPhone] = useState<string | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [isTyping, setIsTyping] = useState(false);

  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      localStorage.removeItem(OLD_STORAGE_KEY);
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredChatState>;
        const isExpired =
          typeof parsed.updatedAt !== 'number' || Date.now() - parsed.updatedAt > INACTIVITY_TTL_MS;
        if (isExpired) {
          localStorage.removeItem(STORAGE_KEY);
        } else {
          if (Array.isArray(parsed.messages) && parsed.messages.length > 0) {
            setMessages(parsed.messages);
          }
          if (typeof parsed.clientPhone === 'string') setClientPhone(parsed.clientPhone);
        }
      }
    } catch {
      // Ignora erro de localStorage
    } finally {
      setHydrated(true);
    }
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      const payload: StoredChatState = {
        messages: messages.slice(-30),
        clientPhone,
        updatedAt: Date.now(),
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignora erro de quota
    }
  }, [messages, clientPhone, hydrated]);

  useEffect(() => {
    if (isOpen) scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [isOpen, messages, isTyping]);

  useEffect(() => {
    if (!isOpen) return;
    // No celular o foco automático abriria o teclado por cima da conversa.
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) inputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || isTyping) return;

      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: text,
      };

      const nextMessages = [...messages, userMsg];
      setMessages(nextMessages);
      setInputValue('');
      setIsTyping(true);

      try {
        const apiMessages = nextMessages
          .filter((m) => m.id !== 'welcome' && !m.id.startsWith('e-'))
          .slice(-13)
          .map((m) => ({ role: m.role, content: m.content }));

        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: apiMessages,
            clientPhone,
          }),
        });

        const data = (await res.json()) as { reply?: string; clientPhone?: string | null; error?: string };

        if (!res.ok || !data.reply) {
          setMessages((prev) => [
            ...prev,
            { id: `e-${Date.now()}`, role: 'assistant', content: data.error || CONNECTION_ERROR },
          ]);
          return;
        }

        if (data.clientPhone) setClientPhone(data.clientPhone);

        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: data.reply!,
          },
        ]);
      } catch {
        setMessages((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: 'assistant',
            content: CONNECTION_ERROR,
          },
        ]);
      } finally {
        setIsTyping(false);
      }
    },
    [messages, clientPhone, isTyping]
  );

  useEffect(() => {
    const handleOpenEvent = (ev: Event) => {
      const customEv = ev as CustomEvent<{ initialMessage?: string }>;
      setIsOpen(true);
      const initial = customEv.detail?.initialMessage?.trim();
      if (initial) {
        void sendMessage(initial);
      }
    };
    window.addEventListener('open-dorothy-chat', handleOpenEvent);
    window.addEventListener('dorothy:open', handleOpenEvent);
    return () => {
      window.removeEventListener('open-dorothy-chat', handleOpenEvent);
      window.removeEventListener('dorothy:open', handleOpenEvent);
    };
  }, [sendMessage]);

  if (isAdmin) return null;

  const handleClear = () => {
    setMessages([WELCOME_MESSAGE]);
    setClientPhone(null);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignora
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(inputValue);
  };

  const showQuickSuggestions = messages.length <= 1 && !isTyping;

  return (
    <>
      {/* Botão flutuante no canto inferior direito */}
      {!isOpen && (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          aria-label="Agendar com a Dorothy"
          className="fixed bottom-5 right-5 z-50 flex items-center gap-3 pl-4 pr-5 py-3.5 rounded-full bg-[#0D0D0D]/95 text-[#FAF7F5] border border-[#D4AF37]/50 shadow-[0_12px_36px_rgba(0,0,0,0.65)] hover:border-[#D4AF37] hover:scale-[1.03] active:scale-95 transition-all duration-300 backdrop-blur-md"
        >
          <span className="relative flex items-center justify-center w-9 h-9 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/40 text-[#D4AF37]">
            <MessageCircleHeart className="w-5 h-5" />
            <span className="absolute -top-0.5 -right-0.5 flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-400 border border-[#0D0D0D]" />
            </span>
          </span>
          <span className="flex flex-col items-start text-left">
            <span className="text-xs sm:text-sm font-semibold tracking-wide text-[#FAF7F5]">
              Agendar com a Dorothy
            </span>
            <span className="text-[10px] text-[#D4AF37] tracking-wider uppercase">
              Concierge Online
            </span>
          </span>
        </button>
      )}

      {/* Janela de Chat Responsiva */}
      {isOpen && (
        <div
          role="dialog"
          aria-label="Chat Concierge Dorothy"
          className="fixed inset-x-3 bottom-3 top-16 sm:inset-auto sm:bottom-5 sm:right-5 sm:w-[390px] sm:h-[580px] z-50 flex flex-col rounded-2xl bg-[#0D0D0D] border border-[#D4AF37]/35 shadow-[0_24px_64px_rgba(0,0,0,0.85)] overflow-hidden"
        >
          {/* Cabeçalho */}
          <div className="flex items-center justify-between px-4 py-3.5 bg-[#161616] border-b border-[#D4AF37]/20">
            <div className="flex items-center gap-3 min-w-0">
              <div className="relative flex items-center justify-center w-10 h-10 rounded-full bg-gradient-to-br from-[#D4AF37] to-[#9E7B22] text-[#0D0D0D] shrink-0">
                <Sparkles className="w-5 h-5" />
                <span className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-400 border-2 border-[#161616]" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-[#FAF7F5] truncate">
                  Dorothy • Concierge Online
                </h2>
                <a
                  href={whatsappUrl('Olá, Maria Aparecida! Gostaria de agendar um horário no MA Studio Beauty.')}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-[#D4AF37]/85 hover:text-[#D4AF37] transition"
                >
                  <span>Abrir no WhatsApp</span>
                  <ExternalLink className="w-2.5 h-2.5" />
                </a>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleClear}
                title="Limpar conversa"
                aria-label="Limpar conversa"
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px] text-[#D5D0CC]/75 hover:text-[#D4AF37] hover:bg-white/5 transition"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Limpar conversa</span>
              </button>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                title="Fechar chat"
                aria-label="Fechar chat"
                className="p-2 rounded-lg text-[#D5D0CC]/70 hover:text-[#FAF7F5] hover:bg-white/5 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Lista de mensagens */}
          <div
            aria-live="polite"
            className="flex-1 overflow-y-auto overscroll-contain px-4 py-4 space-y-3 bg-[#0D0D0D]"
          >
            {messages.map((msg) => {
              const isUser = msg.role === 'user';
              return (
                <div
                  key={msg.id}
                  className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-line ${
                      isUser
                        ? 'bg-[#D4AF37] text-[#0D0D0D] font-medium rounded-br-sm'
                        : 'bg-[#161616] text-[#FAF7F5] border border-[#D4AF37]/20 rounded-bl-sm'
                    }`}
                  >
                    {isUser ? msg.content : renderWithLinks(msg.content)}
                  </div>
                </div>
              );
            })}

            {showQuickSuggestions && (
              <div className="pt-2 flex flex-wrap gap-2">
                {QUICK_SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => void sendMessage(suggestion)}
                    className="text-left text-xs px-3 py-2 rounded-xl bg-[#161616] text-[#D4AF37] border border-[#D4AF37]/30 hover:bg-[#D4AF37]/10 hover:border-[#D4AF37] transition"
                  >
                    {suggestion}
                  </button>
                ))}
                {/* Só no WhatsApp o número é reconhecido; aqui qualquer pessoa poderia digitar o de outra. */}
                <a
                  href={whatsappUrl('Olá! Gostaria de consultar ou remarcar meu horário.')}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-left text-xs px-3 py-2 rounded-xl bg-[#161616] text-[#D4AF37] border border-[#D4AF37]/30 hover:bg-[#D4AF37]/10 hover:border-[#D4AF37] transition"
                >
                  Consultar ou remarcar no WhatsApp
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            )}

            {isTyping && (
              <div className="flex justify-start">
                <div className="bg-[#161616] border border-[#D4AF37]/20 rounded-2xl rounded-bl-sm px-3.5 py-2.5 text-xs text-[#D5D0CC] flex items-center gap-2">
                  <span className="flex gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#D4AF37] animate-bounce [animation-delay:-0.3s]" />
                    <span className="w-1.5 h-1.5 rounded-full bg-[#D4AF37] animate-bounce [animation-delay:-0.15s]" />
                    <span className="w-1.5 h-1.5 rounded-full bg-[#D4AF37] animate-bounce" />
                  </span>
                  <span>Dorothy está digitando...</span>
                </div>
              </div>
            )}

            <div ref={scrollEndRef} />
          </div>

          {/* Input de envio */}
          <form
            onSubmit={handleSubmit}
            className="p-3 bg-[#161616] border-t border-[#D4AF37]/20 flex items-center gap-2"
          >
            <input
              ref={inputRef}
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder="Digite sua mensagem..."
              aria-label="Sua mensagem"
              maxLength={MAX_CHARS}
              enterKeyHint="send"
              className="flex-1 min-w-0 min-h-[44px] px-3.5 rounded-xl bg-[#0D0D0D] text-base text-[#FAF7F5] placeholder:text-[#D5D0CC]/45 border border-white/10 focus:outline-none focus:border-[#D4AF37]/60"
            />
            <button
              type="submit"
              disabled={isTyping || !inputValue.trim()}
              aria-label="Enviar mensagem"
              className="min-h-[44px] w-[44px] flex items-center justify-center rounded-xl bg-[#D4AF37] text-[#0D0D0D] hover:bg-[#E2C04B] disabled:opacity-40 transition shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
          <p className="px-3 pb-2 bg-[#161616] text-[10px] leading-snug text-center text-[#D5D0CC]/70">
            Atendimento por inteligência artificial. Veja como usamos seus dados na{' '}
            <Link href="/privacidade" className="underline hover:text-[#D4AF37]">
              Política de Privacidade
            </Link>
            .
          </p>
        </div>
      )}
    </>
  );
};
