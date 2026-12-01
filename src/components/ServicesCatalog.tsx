import React from 'react';
import Image from 'next/image';
import { Clock, ShieldCheck, Sparkles, MessageCircle } from 'lucide-react';
import { OFFICIAL_SERVICES, STUDIO_CONFIG } from '@/lib/constants';

export const ServicesCatalog: React.FC = () => {
  return (
    <section id="procedimentos" className="py-20 sm:py-28 bg-[#141213] relative">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Cabeçalho da Seção */}
        <div className="text-center max-w-3xl mx-auto mb-16 sm:mb-20">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#1c191a] border border-[#D4AF37]/30 text-gold text-xs uppercase tracking-widest mb-4">
            <Sparkles className="w-3.5 h-3.5" />
            <span>Menu Oficial de Procedimentos</span>
          </div>
          <h2 className="font-serif text-3xl sm:text-5xl font-light text-pearl tracking-wide mb-4">
            Excelência & Personalização em <span className="text-gold italic font-normal">Cada Detalhe</span>
          </h2>
          <p className="font-sans text-sm sm:text-base text-[#D5D0CC] font-light leading-relaxed">
            Selecione o procedimento ideal para a sua rotina. Com apenas um toque, você inicia o agendamento direto com nossa equipe via WhatsApp.
          </p>
        </div>

        {/* Grid dos 6 Procedimentos Oficiais (Mobile-First 320px–428px) */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 sm:gap-8">
          {OFFICIAL_SERVICES.map((servico) => {
            const whatsappLink = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(
              servico.whatsappPreset
            )}`;

            return (
              <div
                key={servico.id}
                className="group relative flex flex-col justify-between rounded-2xl bg-charcoal-card border border-[#272425] hover:border-[#D4AF37]/40 shadow-luxury hover:shadow-luxury-hover transition-all duration-300 overflow-hidden"
              >
                {/* Imagem do Procedimento */}
                <div className="relative w-full h-56 sm:h-64 overflow-hidden bg-[#1c191a]">
                  <Image
                    src={servico.image}
                    alt={servico.title}
                    fill
                    className="object-cover object-center group-hover:scale-105 transition-transform duration-700"
                    sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#141213] via-transparent to-black/20" />

                  {/* Badge de Duração & Categoria */}
                  <div className="absolute top-3 left-3 flex items-center gap-2">
                    <span className="px-2.5 py-1 rounded-full bg-[#141213]/80 backdrop-blur-md text-[10px] uppercase tracking-wider font-medium text-[#FAF7F5] border border-white/10">
                      {servico.category}
                    </span>
                    {servico.maintenanceEligible && (
                      <span className="px-2.5 py-1 rounded-full bg-[#C08478]/80 backdrop-blur-md text-[10px] uppercase tracking-wider font-medium text-white border border-[#C08478]">
                        Manutenção Sugerida
                      </span>
                    )}
                  </div>
                </div>

                {/* Conteúdo Textual do Card */}
                <div className="p-6 flex-1 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs text-gold mb-2 font-medium">
                      <Clock className="w-3.5 h-3.5" />
                      <span>Duração aproximada: {servico.durationMinutes} minutos</span>
                    </div>

                    <h3 className="font-serif text-2xl font-normal text-pearl group-hover:text-gold transition-colors mb-2">
                      {servico.title}
                    </h3>

                    <p className="font-sans text-xs sm:text-sm text-[#D5D0CC] font-light leading-relaxed mb-6">
                      {servico.description}
                    </p>
                  </div>

                  {/* Botão de Ação Direta (Regra dos 2 Toques - Toque Amplo min-h-[48px]) */}
                  <a
                    href={whatsappLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold tracking-wider uppercase shadow-luxury hover:opacity-95 hover:scale-[1.01] active:scale-[0.98] transition-all min-h-[48px]"
                  >
                    <MessageCircle className="w-4 h-4 fill-current" />
                    <span>Agendar Este Procedimento</span>
                  </a>
                </div>
              </div>
            );
          })}
        </div>

        {/* Rodapé da Seção com Nota de Confiança */}
        <div className="mt-14 text-center">
          <p className="text-xs text-[#FAF7F5]/60 flex items-center justify-center gap-2">
            <ShieldCheck className="w-4 h-4 text-gold" />
            <span>Materiais 100% esterilizados em autoclave e produtos de padrão internacional.</span>
          </p>
        </div>
      </div>
    </section>
  );
};
