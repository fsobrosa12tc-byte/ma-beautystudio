import React from 'react';
import Link from 'next/link';
import { Heart, Sparkles, MapPin, Instagram, Lock } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const Footer: React.FC = () => {
  return (
    <footer className="bg-[#0f0e0e] text-[#FAF7F5] border-t border-[#D4AF37]/20 pt-16 pb-12">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-10 pb-12 border-b border-[#272425]">
          {/* Marca & Posicionamento */}
          <div className="md:col-span-5 flex flex-col justify-between">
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

          {/* Links Rápidos */}
          <div className="md:col-span-3">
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
          <div className="md:col-span-4">
            <h4 className="text-xs uppercase tracking-widest text-gold font-medium mb-4">
              Horário de Atendimento
            </h4>
            <p className="text-xs text-[#D5D0CC] leading-relaxed mb-4">
              Segunda a Sábado: 08:00 às 19:00<br />
              Atendimento exclusivo com agendamento prévio.
            </p>
            <div className="p-3.5 rounded-xl bg-[#141213] border border-[#272425]">
              <span className="text-[11px] text-[#FAF7F5]/80 block leading-tight">
                🔒 Seus dados e agendamentos são protegidos sob as diretrizes de segurança e privacidade da LGPD.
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

        {/* Acesso Discreto à Área Administrativa */}
        <div className="mt-4 flex justify-center sm:justify-end">
          <Link
            href="/admin"
            className="text-xs text-stone-500 hover:text-[#D4AF37] transition-colors inline-flex items-center gap-1.5"
          >
            <Lock className="w-3 h-3" aria-hidden="true" />
            <span>Área do Administrador</span>
          </Link>
        </div>
      </div>
    </footer>
  );
};
