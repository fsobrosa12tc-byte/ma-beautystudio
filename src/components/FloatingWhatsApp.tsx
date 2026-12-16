'use client';

import React from 'react';
import { MessageCircle } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const FloatingWhatsApp: React.FC = () => {
  const whatsappUrl = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(
    'Olá, Maria Aparecida! Gostaria de agendar um horário no MA Studio Beauty.'
  )}`;

  return (
    <div className="fixed bottom-5 left-5 z-40 flex items-center group">
      <a
        href={whatsappUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Agendar via WhatsApp"
        className="relative flex items-center justify-center w-12 h-12 rounded-full bg-gradient-to-r from-[#25D366] to-[#128C7E] text-white shadow-luxury hover:scale-110 active:scale-95 transition-all duration-300"
      >
        <MessageCircle className="w-6 h-6 fill-current" />

        {/* Ponto de status online */}
        <span className="absolute top-0.5 right-0.5 flex h-3 w-3">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#D4AF37] opacity-75" />
          <span className="relative inline-flex rounded-full h-3 w-3 bg-[#D4AF37]" />
        </span>
      </a>

      {/* Tooltip Mobile/Desktop */}
      <div className="hidden sm:flex ml-3 px-3 py-1.5 rounded-full bg-[#1c191a]/90 text-pearl text-xs border border-[#D4AF37]/30 shadow-luxury opacity-0 group-hover:opacity-100 transition-opacity duration-300 pointer-events-none">
        <span>WhatsApp</span>
      </div>
    </div>
  );
};
