import React from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { Sparkles, Calendar } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const Navbar: React.FC = () => {
  const whatsappLink = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(
    'Olá, Maria Aparecida! Gostaria de conhecer os horários disponíveis no MA Studio Beauty.'
  )}`;

  return (
    <header className="fixed top-0 left-0 right-0 z-50 bg-[#141213]/80 backdrop-blur-md border-b border-[#D4AF37]/20 transition-all duration-300">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-20 flex items-center justify-between">
        {/* Marca / Logo */}
        <Link href="/" className="flex items-center gap-3 group">
          <div className="relative w-11 h-11 rounded-full overflow-hidden border border-[#D4AF37]/40 shadow-luxury group-hover:border-[#D4AF37] transition-all">
            <Image
              src="/images/logo.jpg"
              alt="Logo MA Studio Beauty"
              fill
              className="object-cover"
              sizes="44px"
              priority
            />
          </div>
          <div className="flex flex-col">
            <span className="font-serif text-xl tracking-wider text-pearl group-hover:text-gold transition-colors">
              MA STUDIO BEAUTY
            </span>
            <span className="text-[10px] tracking-widest uppercase text-[#C08478] font-sans">
              Maria Aparecida da Silva
            </span>
          </div>
        </Link>

        {/* Links Desktop */}
        <nav className="hidden md:flex items-center gap-8 text-xs uppercase tracking-widest text-[#FAF7F5]/80 font-sans">
          <a href="#procedimentos" className="hover:text-gold transition-colors">
            Procedimentos
          </a>
          <a href="#experiencia" className="hover:text-gold transition-colors">
            O Espaço
          </a>
          <a href="#sobre" className="hover:text-gold transition-colors">
            A Especialista
          </a>
          <a href="#localizacao" className="hover:text-gold transition-colors">
            Manoel Viana / RS
          </a>
        </nav>

        {/* Botão CTA Topo */}
        <div className="flex items-center gap-3">
          <a
            href={whatsappLink}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 px-4 py-2.5 rounded-full bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold tracking-wider uppercase shadow-luxury hover:opacity-95 hover:scale-[1.02] active:scale-[0.98] transition-all min-h-[44px]"
          >
            <Calendar className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Agendar Horário</span>
            <span className="sm:hidden">Agendar</span>
          </a>
        </div>
      </div>
    </header>
  );
};
