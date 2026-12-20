import React from 'react';
import Link from 'next/link';
import { MapPin, Instagram, Lock, ShieldCheck } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';
import { describeOpeningDays, type StudioScheduleConfig } from '@/lib/studio-config';

export const Footer: React.FC<{ schedule: StudioScheduleConfig }> = ({ schedule }) => {
  return (
    <footer className="bg-[#0f0e0e] text-[#FAF7F5] border-t border-[#D4AF37]/20 pt-16 pb-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Marca & Posicionamento + Área do Administrador */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8 items-start pb-12 border-b border-[#272425]">
          {/* Marca & Posicionamento */}
          <div className="flex flex-col justify-between">
            <div>
              <span className="font-serif text-2xl tracking-wider text-pearl block mb-1">
                MA STUDIO BEAUTY
              </span>
              <span className="text-xs tracking-widest uppercase text-gold block mb-4">
                Maria Aparecida da Silva
              </span>
              <p className="font-sans text-xs text-[#D5D0CC] leading-relaxed max-w-sm">
                Studio boutique de Nail Design especializado em Alongamentos em Molde F1, Soft Gel, Banho de Gel, Blindagem e Spa dos Pés em Manoel Viana / RS.
              </p>
            </div>
            <div className="mt-6 flex items-center gap-4 text-xs text-[#FAF7F5]/70">
              <span className="flex items-center gap-1">
                <MapPin className="w-3.5 h-3.5 text-gold" />
                Manoel Viana / RS
              </span>
              <span>•</span>
              <a
                href={STUDIO_CONFIG.instagramUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:text-gold transition-colors flex items-center gap-1"
              >
                <Instagram className="w-3.5 h-3.5 text-[#C08478]" />
                @studioma.beauty
              </a>
            </div>
          </div>

          {/* Área do Administrador */}
          <div className="rounded-2xl border border-[#272425] bg-[#141213] p-5 sm:p-6">
            <div className="flex items-center gap-2">
              <Lock className="w-3.5 h-3.5 text-[#D4AF37] shrink-0" aria-hidden="true" />
              <h3 className="text-xs font-semibold tracking-[0.2em] text-[#D4AF37] uppercase">
                ÁREA DO ADMINISTRADOR
              </h3>
            </div>
            <p className="text-xs text-stone-400 mt-1">
              Acesso restrito exclusivo para gestão operacional de Maria Aparecida da Silva.
            </p>

            <ul className="text-xs text-stone-300 space-y-1.5 mt-3">
              <li>
                <strong className="text-[#FAF7F5] font-medium">Conexão WhatsApp (QR Code):</strong> Pareamento seguro do aparelho oficial para ativar o Concierge IA 24/7.
              </li>
              <li>
                <strong className="text-[#FAF7F5] font-medium">Agenda em Tempo Real:</strong> Acompanhamento ao vivo dos horários agendados, confirmados e bloqueios do dia.
              </li>
              <li>
                <strong className="text-[#FAF7F5] font-medium">Acesso Único Protegido:</strong> Autenticação exclusiva via e-mail e senha autorizados.
              </li>
            </ul>

            <Link
              href="/admin"
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-[#D4AF37]/40 bg-[#D4AF37]/10 hover:bg-[#D4AF37]/20 text-[#D4AF37] text-xs font-medium transition-all"
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Acessar Painel Administrativo →</span>
            </Link>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-10 py-10 border-b border-[#272425]">
          {/* Links Rápidos */}
          <div className="md:col-span-5">
            <h4 className="text-xs uppercase tracking-widest text-gold font-medium mb-4">
              Procedimentos
            </h4>
            <ul className="space-y-2 text-xs text-[#D5D0CC]">
              <li>Esmaltação Tradicional / Gel</li>
              <li>Blindagem de Unhas</li>
              <li>Banho de Gel</li>
              <li>Alongamento Molde F1 & Soft Gel</li>
              <li>Manutenção Especializada</li>
              <li>Plástica e Spa dos Pés</li>
            </ul>
          </div>

          {/* Atendimento & Horários */}
          <div className="md:col-span-7">
            <h4 className="text-xs uppercase tracking-widest text-gold font-medium mb-4">
              Horário de Atendimento
            </h4>
            <p className="text-xs text-[#D5D0CC] leading-relaxed mb-4">
              {describeOpeningDays(schedule)}: {schedule.horarioInicio} às {schedule.horarioFim}
              <br />
              Atendimento exclusivo com agendamento prévio.
            </p>
            <div className="p-3.5 rounded-xl bg-[#141213] border border-[#272425]">
              <span className="text-[11px] text-[#FAF7F5]/80 block leading-tight">
                🔒 Seus dados são usados apenas para o seu atendimento. Leia a{' '}
                <Link href="/privacidade" className="underline hover:text-gold">
                  Política de Privacidade
                </Link>
                .
              </span>
            </div>
          </div>
        </div>

        {/* Linha Final de Créditos */}
        <div className="pt-8 flex flex-col sm:flex-row items-center justify-between text-xs text-[#FAF7F5]/50 gap-4">
          <p>© {new Date().getFullYear()} MA Studio Beauty. Todos os direitos reservados.</p>
          <p className="flex items-center gap-1">
            Desenvolvido por <strong className="text-gold font-medium">Marks AI</strong> — Engenharia de Software & IA
          </p>
        </div>
      </div>
    </footer>
  );
};
