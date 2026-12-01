'use client';

import React from 'react';
import { MessageCircle } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const FloatingWhatsApp: React.FC = () => {
  const whatsappUrl = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(
    'Olá, Maria Aparecida! Gostaria de agendar um horário no MA Studio Beauty.'
  )}`;

  return (
    <div className="fixed bottom-6 right-6 z-50 flex items-center group">
      {/* Tooltip Mobile/Desktop */}
      <div className="hidden sm:flex mr-3 px-3 py-1.5 rounded-full bg-[#1c191a]/90 text-pearl text-xs border border-[#D4AF37]/30 shadow-luxury opacity-0 group-hover:opacity-100 transition-opacity duration-300 pointer-events-none">
        <span>Agende pelo WhatsApp</span>
      </div>

      <a
        href={whatsappUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Agendar via WhatsApp"
        className="relative flex items-center justify-center w-14 h-14 rounded-full bg-gradient-to-r from-[#25D366] to-[#128C7E] text-white shadow-luxury hover:scale-110 active:scale-95 transition-all duration-300"
      >
        <MessageCircle className="w-7 h-7 fill-current" />

        {/* Ponto de status online */}
        <span className="absolute top-1 right-1 flex h-3.5 w-3.5">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#D4AF37] opacity-75" />
          <span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-[#D4AF37]" />
        </span>
      </a>
    </div>
  );
};
