import React from 'react';
import Image from 'next/image';
import { Award, Heart, Sparkles, CheckCircle2 } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const AboutOwner: React.FC = () => {
  const whatsappLink = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(
    'Olá, Cida! Vi sua história no site e gostaria de agendar um horário com você no MA Studio Beauty.'
  )}`;

  return (
    <section id="sobre" className="py-20 sm:py-28 bg-[#181516] relative overflow-hidden border-y border-[#D4AF37]/15">
      {/* Luz ambiente de fundo */}
      <div className="absolute top-1/2 left-0 -translate-y-1/2 w-96 h-96 bg-[#D4AF37]/5 rounded-full blur-3xl pointer-events-none" />

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-16 items-center">
          {/* Coluna da Imagem */}
          <div className="lg:col-span-5 flex justify-center">
            <div className="relative w-72 sm:w-80 md:w-96 aspect-[4/5] rounded-3xl overflow-hidden border-2 border-[#D4AF37]/30 shadow-luxury">
              <Image
                src="/images/cida-profile.jpg"
                alt="Maria Aparecida da Silva - MA Studio Beauty"
                fill
                className="object-cover object-top"
                sizes="(max-width: 1024px) 100vw, 40vw"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#141213] via-transparent to-transparent" />
              <div className="absolute bottom-4 left-4 right-4 p-4 rounded-xl bg-[#141213]/85 backdrop-blur-md border border-[#D4AF37]/20 text-center">
                <span className="font-serif text-lg text-pearl block">Maria Aparecida da Silva</span>
                <span className="text-[11px] text-gold tracking-widest uppercase">Nail Designer & Idealizadora</span>
              </div>
            </div>
          </div>

          {/* Coluna Biográfica */}
          <div className="lg:col-span-7 flex flex-col justify-center">
            <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-[#1c191a] border border-[#D4AF37]/30 text-gold text-xs uppercase tracking-widest mb-4 w-fit">
              <Sparkles className="w-3.5 h-3.5" />
              <span>Vocação, Arte e Cuidado</span>
            </div>

            <h2 className="font-serif text-3xl sm:text-5xl font-light text-pearl leading-tight mb-6">
              A paixão por transformar cada detalhe em um <span className="text-gold italic font-normal">momento de autocuidado</span>.
            </h2>

            <p className="font-sans text-sm sm:text-base text-[#D5D0CC] font-light leading-relaxed mb-4">
              À frente do <strong>MA Studio Beauty</strong> em Manoel Viana / RS, <strong>Maria Aparecida da Silva</strong> une técnicas modernas de alta precisão — como Alongamento em Molde F1, Soft Gel e Banho de Gel — ao compromisso irrestrito com a saúde da lâmina natural.
            </p>

            <p className="font-sans text-sm sm:text-base text-[#D5D0CC] font-light leading-relaxed mb-8">
              Mais do que um procedimento estético, cada atendimento é projetado para ser um momento de pausa, acolhimento e renovação da autoestima, em um ambiente silencioso, elegante e privativo.
            </p>

            {/* Diferenciais da Especialista */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-8">
              <div className="flex items-start gap-3 p-3.5 rounded-xl bg-[#141213]/60 border border-[#272425]">
                <CheckCircle2 className="w-5 h-5 text-gold shrink-0 mt-0.5" />
                <span className="text-xs text-[#FAF7F5] leading-relaxed">
                  Técnicas milimétricas que respeitam a anatomia da unha natural.
                </span>
              </div>
              <div className="flex items-start gap-3 p-3.5 rounded-xl bg-[#141213]/60 border border-[#272425]">
                <CheckCircle2 className="w-5 h-5 text-gold shrink-0 mt-0.5" />
                <span className="text-xs text-[#FAF7F5] leading-relaxed">
                  Biossegurança rigorosa e protocolos de esterilização hospitalar.
                </span>
              </div>
              <div className="flex items-start gap-3 p-3.5 rounded-xl bg-[#141213]/60 border border-[#272425]">
                <CheckCircle2 className="w-5 h-5 text-gold shrink-0 mt-0.5" />
                <span className="text-xs text-[#FAF7F5] leading-relaxed">
                  Acabamento ultrafino e durabilidade prolongada sem descolamento.
                </span>
              </div>
              <div className="flex items-start gap-3 p-3.5 rounded-xl bg-[#141213]/60 border border-[#272425]">
                <CheckCircle2 className="w-5 h-5 text-gold shrink-0 mt-0.5" />
                <span className="text-xs text-[#FAF7F5] leading-relaxed">
                  Experiência multissensorial com produtos importados e emolientes nobres.
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4">
              <a
                href={whatsappLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-2 px-8 py-4 rounded-full bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold tracking-wider uppercase shadow-luxury hover:opacity-95 hover:scale-[1.02] active:scale-[0.98] transition-all min-h-[48px]"
              >
                <span>Falar Diretamente com a Cida</span>
              </a>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
