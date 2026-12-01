'use client';

import React, { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { Sparkles, Calendar, ChevronDown, Award, MapPin } from 'lucide-react';
import { STUDIO_CONFIG } from '@/lib/constants';

export const HeroScrollCanvas: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [framesLoaded, setFramesLoaded] = useState(false);
  const [images, setImages] = useState<HTMLImageElement[]>([]);
  const frameCount = 240; // Sequência completa de 240 frames extraídos do hero.mp4

  useEffect(() => {
    let isMounted = true;
    const loadedImages: HTMLImageElement[] = [];
    let loadCount = 0;

    // Pré-carrega frames em background
    for (let i = 1; i <= frameCount; i++) {
      const img = new window.Image();
      const frameNumber = String(i).padStart(3, '0');
      img.src = `/frames/frame-${frameNumber}.webp`;

      img.onload = () => {
        if (!isMounted) return;
        loadCount++;
        if (loadCount >= Math.min(10, frameCount)) {
          setFramesLoaded(true);
        }
      };

      img.onerror = () => {
        // Fallback elegante caso a sequência física de WebP não esteja disponível
        if (!isMounted) return;
        setFramesLoaded(false);
      };

      loadedImages.push(img);
    }

    setImages(loadedImages);

    return () => {
      isMounted = false;
    };
  }, []);

  // Scrubbing suave via Scroll no Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animationFrameId: number;

    const render = () => {
      const container = containerRef.current;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      const windowHeight = window.innerHeight;
      const totalScrollable = container.offsetHeight - windowHeight;

      if (totalScrollable <= 0) return;

      const currentScroll = Math.max(0, -rect.top);
      const scrollFraction = Math.min(1, Math.max(0, currentScroll / totalScrollable));

      if (images.length > 0 && framesLoaded) {
        const frameIndex = Math.min(
          images.length - 1,
          Math.floor(scrollFraction * images.length)
        );
        const image = images[frameIndex];

        if (image && image.complete && image.naturalWidth > 0) {
          canvas.width = canvas.offsetWidth;
          canvas.height = canvas.offsetHeight;
          ctx.clearRect(0, 0, canvas.width, canvas.height);

          // Ajusta imagem proporcionalmente ao canvas (cover)
          const scale = Math.max(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
          const x = (canvas.width - image.naturalWidth * scale) / 2;
          const y = (canvas.height - image.naturalHeight * scale) / 2;
          ctx.drawImage(image, x, y, image.naturalWidth * scale, image.naturalHeight * scale);
        }
      }
    };

    const onScroll = () => {
      cancelAnimationFrame(animationFrameId);
      animationFrameId = requestAnimationFrame(render);
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    render();

    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      cancelAnimationFrame(animationFrameId);
    };
  }, [images, framesLoaded]);

  const whatsappLink = `https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent(
    'Olá, Maria Aparecida! Gostaria de agendar um atendimento exclusivo no MA Studio Beauty.'
  )}`;

  return (
    <section ref={containerRef} className="relative w-full min-h-[100vh] lg:min-h-[120vh] bg-[#141213]">
      {/* Background Cinematográfico: Canvas ou Imagem de Alta Resolução como Fallback */}
      <div className="sticky top-0 h-screen w-full overflow-hidden flex items-center justify-center">
        {framesLoaded ? (
          <canvas
            ref={canvasRef}
            className="absolute inset-0 w-full h-full object-cover z-0 opacity-70"
          />
        ) : (
          <div className="absolute inset-0 w-full h-full z-0">
            <Image
              src="/images/hero-banner.jpg"
              alt="MA Studio Beauty Experience"
              fill
              className="object-cover object-center opacity-40 scale-105 transition-transform duration-1000"
              priority
              sizes="100vw"
            />
            {/* Gradiente aveludado de sobreposição */}
            <div className="absolute inset-0 bg-gradient-to-t from-[#141213] via-[#141213]/60 to-[#141213]/80" />
            <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(212,175,55,0.08)_0%,transparent_70%)]" />
          </div>
        )}

        {/* Camadas Tipográficas Editoriais de Alto Padrão */}
        <div className="relative z-10 max-w-4xl mx-auto px-4 sm:px-6 text-center flex flex-col items-center justify-center pt-16">
          {/* Badge de Localização Exclusiva */}
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#1c191a]/80 border border-[#D4AF37]/30 backdrop-blur-md mb-6 shadow-luxury">
            <MapPin className="w-3.5 h-3.5 text-gold" />
            <span className="text-[11px] sm:text-xs tracking-widest uppercase font-medium text-[#FAF7F5]">
              Manoel Viana / RS • Atendimento com Hora Marcada
            </span>
          </div>

          {/* Título Principal Editorial */}
          <h1 className="font-serif text-4xl sm:text-6xl md:text-7xl font-light tracking-wide text-pearl leading-[1.1] mb-4">
            A Arte da <span className="text-gold-gradient font-normal italic">Precisão & Sofisticação</span> em Suas Unhas
          </h1>

          {/* Subtítulo Sensorial */}
          <p className="font-sans text-sm sm:text-base md:text-lg text-[#D5D0CC] max-w-2xl font-light leading-relaxed mb-8">
            Um refúgio boutique exclusivo para quem valoriza acabamento milimétrico,
            saúde da lâmina ungueal e estética impecável pelas mãos de{' '}
            <strong className="text-pearl font-medium">Maria Aparecida da Silva</strong>.
          </p>

          {/* CTAs Imediatos - Regra dos 2 Toques */}
          <div className="flex flex-col sm:flex-row items-center gap-4 w-full sm:w-auto">
            <a
              href={whatsappLink}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-3 px-8 py-4 rounded-full bg-gradient-to-r from-[#D4AF37] via-[#E5C768] to-[#C08478] text-[#141213] font-semibold text-sm tracking-wider uppercase shadow-luxury hover:shadow-luxury-hover hover:scale-[1.02] active:scale-[0.98] transition-all min-h-[52px]"
            >
              <Calendar className="w-4 h-4 text-[#141213]" />
              <span>Agendar Horário no WhatsApp</span>
            </a>

            <a
              href="#procedimentos"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-4 rounded-full bg-[#1c191a]/90 hover:bg-[#272425] text-pearl border border-[#D4AF37]/30 text-xs tracking-widest uppercase font-medium transition-all min-h-[52px]"
            >
              <span>Conhecer os 6 Serviços</span>
              <ChevronDown className="w-3.5 h-3.5 text-gold" />
            </a>
          </div>

          {/* Micro Prova Social no Hero */}
          <div className="mt-12 flex items-center justify-center gap-6 text-xs text-[#FAF7F5]/70">
            <div className="flex items-center gap-1.5">
              <Award className="w-4 h-4 text-gold" />
              <span>Técnica Molde F1 & Gel</span>
            </div>
            <div className="w-1 h-1 rounded-full bg-[#D4AF37]/40" />
            <div className="flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-[#C08478]" />
              <span>Ambiente Privativo</span>
            </div>
            <div className="w-1 h-1 rounded-full bg-[#D4AF37]/40" />
            <div className="flex items-center gap-1.5">
              <span className="text-gold font-medium">5.0 ★</span>
              <span>Google Avaliações</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
