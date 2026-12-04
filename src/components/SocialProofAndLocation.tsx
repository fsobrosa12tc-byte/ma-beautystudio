import React from 'react';
import Image from 'next/image';
import { Instagram, Star, MapPin, Navigation, ExternalLink, Heart } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const SocialProofAndLocation: React.FC = () => {
  return (
    <section id="localizacao" className="py-20 sm:py-28 bg-[#141213] relative">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Seção Instagram & Prova Social */}
        <div className="mb-20">
          <div className="text-center max-w-2xl mx-auto mb-12">
            <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-[#1c191a] border border-[#D4AF37]/30 text-gold text-xs uppercase tracking-widest mb-4">
              <Instagram className="w-3.5 h-3.5 text-[#C08478]" />
              <span>@studioma.beauty</span>
            </div>
            <h2 className="font-serif text-3xl sm:text-4xl font-light text-pearl">
              Inspire-se com Nossa <span className="text-gold italic font-normal">Galeria Editorial</span>
            </h2>
            <p className="font-sans text-xs sm:text-sm text-[#D5D0CC] mt-2">
              Acompanhe novidades, transformações reais e bastidores diretamente pelo nosso feed no Instagram.
            </p>
          </div>

          {/* Banner / Kit de Destaques do Instagram */}
          <div className="relative w-full aspect-[16/7] sm:aspect-[21/9] rounded-2xl overflow-hidden border border-[#D4AF37]/25 shadow-luxury">
            <Image
              src="/images/instagram-kit.jpg"
              alt="Destaques do Instagram MA Studio Beauty"
              fill
              className="object-cover"
              sizes="100vw"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#141213] via-transparent to-transparent flex items-end justify-center p-6 sm:p-8">
              <a
                href={STUDIO_CONFIG.instagramUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-6 py-3 rounded-full bg-[#141213]/90 hover:bg-[#141213] text-pearl border border-[#D4AF37]/40 text-xs uppercase tracking-widest font-medium backdrop-blur-md shadow-luxury hover:scale-105 transition-all min-h-[44px]"
              >
                <Instagram className="w-4 h-4 text-[#C08478]" />
                <span>Seguir @studioma.beauty no Instagram</span>
                <ExternalLink className="w-3 h-3 text-gold" />
              </a>
            </div>
          </div>
        </div>

        {/* Avaliação Google 5 Estrelas & Localização */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          {/* Card Google Avaliações */}
          <div className="lg:col-span-5 flex flex-col justify-between p-8 rounded-2xl bg-charcoal-card border border-[#272425]">
            <div>
              <div className="flex items-center gap-1.5 text-gold mb-4">
                {[...Array(5)].map((_, i) => (
                  <Star key={i} className="w-5 h-5 fill-current" />
                ))}
                <span className="text-sm font-semibold text-pearl ml-2">5.0 / 5.0</span>
              </div>

              <h3 className="font-serif text-2xl text-pearl mb-3">
                Reconhecimento das Nossas Clientes
              </h3>

              <p className="font-sans text-xs sm:text-sm text-[#D5D0CC] font-light leading-relaxed mb-6">
                “O MA Studio Beauty é sinônimo de paciência, capricho e perfeição em Manoel Viana. O alongamento não quebra e as unhas ficam com aspecto 100% natural!”
              </p>

              <div className="p-4 rounded-xl bg-[#141213]/80 border border-[#D4AF37]/20 flex items-center gap-3">
                <Heart className="w-5 h-5 text-[#C08478] shrink-0" />
                <span className="text-xs text-[#FAF7F5]">
                  Já é nossa cliente? Deixe também a sua avaliação oficial no Google Perfil da Empresa.
                </span>
              </div>
            </div>

            <div className="mt-8">
              <a
                href={STUDIO_CONFIG.googleReviewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-[#1c191a] hover:bg-[#272425] text-gold border border-[#D4AF37]/40 text-xs font-semibold tracking-wider uppercase transition-all min-h-[48px]"
              >
                <Star className="w-4 h-4 fill-current" />
                <span>Avaliar no Google</span>
              </a>
            </div>
          </div>

          {/* Card Localização & Mapa Interativo Manoel Viana / RS */}
          <div className="lg:col-span-7 flex flex-col justify-between p-8 rounded-2xl bg-charcoal-card border border-[#272425]">
            <div>
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#1c191a] border border-[#D4AF37]/30 text-gold text-xs uppercase tracking-widest mb-4">
                <MapPin className="w-3.5 h-3.5" />
                <span>Localização Privilegiada</span>
              </div>

              <h3 className="font-serif text-2xl text-pearl mb-2">
                Manoel Viana — Rio Grande do Sul
              </h3>

              <p className="font-sans text-xs sm:text-sm text-[#D5D0CC] font-light leading-relaxed mb-6">
                Atendimento exclusivamente com hora marcada para proporcionar total privacidade e pontualidade.
              </p>

              {/* Embed Interativo do Google Maps */}
              <div className="w-full h-56 rounded-xl overflow-hidden border border-[#272425] mb-6">
                <iframe
                  title="Mapa Manoel Viana RS"
                  width="100%"
                  height="100%"
                  style={{ border: 0, filter: 'invert(90%) hue-rotate(180deg)' }}
                  loading="lazy"
                  allowFullScreen
                  referrerPolicy="no-referrer-when-downgrade"
                  src={`https://maps.google.com/maps?q=${encodeURIComponent(STUDIO_CONFIG.address)}&z=16&ie=UTF8&output=embed`}
                />
              </div>
            </div>

            <div>
              <a
                href={STUDIO_CONFIG.googleMapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold tracking-wider uppercase shadow-luxury hover:opacity-95 transition-all min-h-[48px]"
              >
                <Navigation className="w-4 h-4" />
                <span>Abrir Rota no Google Maps (Como Chegar)</span>
              </a>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
