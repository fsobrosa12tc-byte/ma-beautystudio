'use client';

import React, { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { Sparkles, Calendar, ChevronDown, Award, MapPin } from 'lucide-react';
import { openDorothyChat } from './DorothyChatWidget';

/**
 * ============================================================================
 *  CONFIGURAÇÃO DO SCROLL DO VÍDEO  (ajuste aqui)
 * ============================================================================
 *  SCROLL_SCREENS_*: quantas "telas" de rolagem o vídeo inteiro ocupa.
 *    - 3  = vídeo passa rápido (≈ 10px de rolagem por frame em celular)
 *    - 4  = equilibrado (padrão no celular)
 *    - 6+ = bem cinematográfico/lento
 *  SMOOTHING: 0.05 = muito suave/"pesado" … 0.3 = acompanha o dedo de perto.
 * ============================================================================
 */
const FRAME_COUNT = 240;
const SCROLL_SCREENS_MOBILE = 4;
const SCROLL_SCREENS_DESKTOP = 5;
const SMOOTHING = 0.14;
const PRELOAD_CONCURRENCY = 6;
/** No celular basta 1 a cada 2 quadros: metade dos downloads, sem diferença visível na rolagem. */
const FRAME_STEP_MOBILE = 2;
/** Quadro único mostrado com movimento reduzido ou economia de dados. */
const STATIC_FRAME = Math.round(0.85 * (FRAME_COUNT - 1));

/** Fração da rolagem em que o texto de abertura some / o texto final aparece. */
const INTRO_FADE_END = 0.14;
const OUTRO_FADE_START = 0.86;
const OUTRO_FADE_END = 0.96;

const frameSrc = (index: number) => `/frames/frame-${String(index + 1).padStart(3, '0')}.webp`;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

type Mode = 'static' | 'mobile' | 'desktop';

function detectMode(): Mode {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  if (connection?.saveData || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 'static';
  return window.matchMedia('(min-width: 768px)').matches ? 'desktop' : 'mobile';
}

/** Ordem de carregamento: primeiro quadros espaçados, depois os do meio, para rolagens rápidas. */
function loadingOrder(step: number): number[] {
  const order = new Set<number>();
  for (let stride = step * 16; stride >= step; stride /= 2) {
    for (let i = 0; i < FRAME_COUNT; i += stride) order.add(i);
  }
  return [...order];
}

export const HeroScrollCanvas: React.FC = () => {
  const sectionRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const introRef = useRef<HTMLDivElement>(null);
  const outroRef = useRef<HTMLDivElement>(null);
  const framesRef = useRef<(HTMLImageElement | null)[]>(new Array(FRAME_COUNT).fill(null));

  const [canvasReady, setCanvasReady] = useState(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const reducedMotion = mode === 'static';

  // Preferências do aparelho: movimento reduzido, economia de dados e largura da tela.
  useEffect(() => {
    const queries = ['(prefers-reduced-motion: reduce)', '(min-width: 768px)'].map((q) => window.matchMedia(q));
    const sync = () => setMode(detectMode());
    sync();
    queries.forEach((q) => q.addEventListener('change', sync));
    return () => queries.forEach((q) => q.removeEventListener('change', sync));
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const section = sectionRef.current;
    const intro = introRef.current;
    const outro = outroRef.current;
    if (!canvas || !section || !mode) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    let raf = 0;
    const step = mode === 'mobile' ? FRAME_STEP_MOBILE : 1;
    const lastFrame = Math.floor((FRAME_COUNT - 1) / step) * step;
    // Com movimento reduzido mostramos um quadro estático (perto do final do vídeo).
    let target = reducedMotion ? 0.85 : 0;
    let current = target;
    let lastDrawn = -1;

    /** Desenha o frame correspondente a `current` (ou o carregado mais próximo). */
    const draw = (force = false) => {
      const wanted = reducedMotion ? STATIC_FRAME : Math.round((current * lastFrame) / step) * step;
      if (!force && wanted === lastDrawn) return;

      let img: HTMLImageElement | null = null;
      let used = -1;
      for (let d = 0; d < FRAME_COUNT && !img; d++) {
        for (const i of [wanted - d, wanted + d]) {
          const candidate = framesRef.current[i];
          if (candidate && candidate.complete && candidate.naturalWidth > 0) {
            img = candidate;
            used = i;
            break;
          }
        }
      }
      if (!img) return;

      const cw = canvas.width;
      const ch = canvas.height;
      const scale = Math.max(cw / img.naturalWidth, ch / img.naturalHeight); // "cover"
      const w = img.naturalWidth * scale;
      const h = img.naturalHeight * scale;
      ctx.drawImage(img, (cw - w) / 2, (ch - h) / 2, w, h);
      // Se usamos um frame substituto, tentamos de novo quando o correto chegar.
      lastDrawn = used === wanted ? wanted : -1;
    };

    /** Ajusta a resolução do canvas (só quando a tela muda, nunca a cada frame). */
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(canvas.clientWidth * dpr);
      const h = Math.round(canvas.clientHeight * dpr);
      if (w === 0 || h === 0) return;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      draw(true);
    };

    const readProgress = () => {
      const scrollable = section.offsetHeight - window.innerHeight;
      if (scrollable <= 0) return reducedMotion ? 0.85 : 0;
      return clamp01(-section.getBoundingClientRect().top / scrollable);
    };

    /** Texto de abertura some no começo; chamada final aparece no fim. */
    const updateOverlays = (progress: number) => {
      if (intro) {
        const o = reducedMotion ? 1 : 1 - clamp01(progress / INTRO_FADE_END);
        intro.style.opacity = String(o);
        intro.style.transform = `translateY(${(1 - o) * -24}px)`;
        intro.style.pointerEvents = o > 0.3 ? 'auto' : 'none';
      }
      if (outro) {
        const o = reducedMotion ? 0 : clamp01((progress - OUTRO_FADE_START) / (OUTRO_FADE_END - OUTRO_FADE_START));
        outro.style.opacity = String(o);
        outro.style.transform = `translateY(${(1 - o) * 24}px)`;
        outro.style.pointerEvents = o > 0.3 ? 'auto' : 'none';
      }
    };

    const tick = () => {
      raf = 0;
      const diff = target - current;
      current = Math.abs(diff) < 0.0004 ? target : current + diff * SMOOTHING;
      draw();
      if (current !== target) raf = requestAnimationFrame(tick);
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };

    const onScroll = () => {
      target = readProgress();
      updateOverlays(target);
      schedule();
    };

    const onResize = () => {
      resize();
      onScroll();
    };

    const loadFrame = (i: number) =>
      new Promise<void>((resolve) => {
        if (framesRef.current[i]) return resolve();
        const img = new window.Image();
        img.decoding = 'async';
        img.onload = () => {
          if (!cancelled) {
            framesRef.current[i] = img;
            setCanvasReady(true);
            if (lastDrawn === -1) draw(true); // havia um quadro substituto (ou nenhum) na tela
          }
          resolve();
        };
        img.onerror = () => resolve(); // frame com falha: o vizinho cobre
        img.src = frameSrc(i);
      });

    // O 1º quadro vem já; os demais só depois que a página carregou (ou na primeira rolagem),
    // para não disputar a conexão com textos e imagens.
    let preloadStarted = false;
    const startPreload = () => {
      if (preloadStarted || cancelled) return;
      preloadStarted = true;
      const queue = loadingOrder(step);
      const worker = async () => {
        for (let i = queue.shift(); i !== undefined && !cancelled; i = queue.shift()) await loadFrame(i);
      };
      for (let w = 0; w < PRELOAD_CONCURRENCY; w++) void worker();
    };
    let preloadTimer: ReturnType<typeof setTimeout> | undefined;
    const schedulePreload = () => {
      preloadTimer = setTimeout(startPreload, 1_200);
    };

    void loadFrame(reducedMotion ? STATIC_FRAME : 0);
    if (!reducedMotion) {
      window.addEventListener('scroll', startPreload, { passive: true, once: true });
      if (document.readyState === 'complete') schedulePreload();
      else window.addEventListener('load', schedulePreload, { once: true });
    }

    resize();
    onScroll();
    if (!reducedMotion) {
      window.addEventListener('scroll', onScroll, { passive: true });
    }
    window.addEventListener('resize', onResize, { passive: true });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      clearTimeout(preloadTimer);
      window.removeEventListener('load', schedulePreload);
      window.removeEventListener('scroll', startPreload);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
    };
  }, [mode, reducedMotion]);

  const screens = mode === 'desktop' ? SCROLL_SCREENS_DESKTOP : SCROLL_SCREENS_MOBILE;
  // altura total = 1 tela (a que fica "presa") + N telas de rolagem do vídeo
  const sectionStyle: React.CSSProperties = reducedMotion ? { height: '100svh' } : { height: `${(screens + 1) * 100}svh` };

  return (
    <section ref={sectionRef} style={sectionStyle} className="relative w-full bg-[#141213]">
      <div className="sticky top-0 h-svh w-full overflow-hidden">
        {/* Fallback: imagem estática enquanto o 1º frame carrega (ou se falhar) */}
        <div
          className={`absolute inset-0 z-0 transition-opacity duration-700 ${canvasReady ? 'opacity-0' : 'opacity-100'}`}
          aria-hidden="true"
        >
          <Image
            src="/images/hero-banner.jpg"
            alt=""
            fill
            className="object-cover object-center opacity-40"
            priority
            sizes="100vw"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#141213] via-[#141213]/60 to-[#141213]/80" />
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(212,175,55,0.08)_0%,transparent_70%)]" />
        </div>

        {/* Vídeo em frames: sempre montado; aparece suavemente quando pronto */}
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className={`absolute inset-0 z-0 h-full w-full transition-opacity duration-700 ${
            canvasReady ? 'opacity-70' : 'opacity-0'
          }`}
        />
        {/* Véu para manter o texto legível */}
        <div className="pointer-events-none absolute inset-0 z-[1] bg-gradient-to-b from-[#141213]/55 via-transparent to-[#141213]/70" />

        {/* ===== Texto de abertura (some conforme a pessoa rola) ===== */}
        <div
          ref={introRef}
          className="absolute inset-0 z-10 flex items-center justify-center px-4 pt-16 text-center sm:px-6 will-change-[opacity,transform]"
        >
          <div className="mx-auto flex max-w-4xl flex-col items-center justify-center">
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-[#D4AF37]/30 bg-[#1c191a]/80 px-3.5 py-1.5 shadow-luxury backdrop-blur-md">
              <MapPin className="h-3.5 w-3.5 text-gold" />
              <span className="text-[11px] font-medium uppercase tracking-widest text-[#FAF7F5] sm:text-xs">
                Manoel Viana / RS — Atendimento com Hora Marcada
              </span>
            </div>

            <h1 className="mb-4 font-serif text-4xl font-light leading-[1.1] tracking-wide text-pearl sm:text-6xl md:text-7xl">
              A Arte da <span className="text-gold-gradient font-normal italic">Precisão & Sofisticação</span> em Suas Unhas
            </h1>

            <p className="mb-8 max-w-2xl font-sans text-sm font-light leading-relaxed text-[#D5D0CC] sm:text-base md:text-lg">
              Um refúgio boutique exclusivo para quem valoriza acabamento milimétrico, saúde da lâmina ungueal e estética
              impecável pelas mãos de <strong className="font-medium text-pearl">Maria Aparecida da Silva</strong>.
            </p>

            <div className="flex w-full flex-col items-center gap-4 sm:w-auto sm:flex-row">
              <button
                type="button"
                onClick={() => openDorothyChat()}
                className="inline-flex min-h-[52px] w-full items-center justify-center gap-3 rounded-full bg-gradient-to-r from-[#D4AF37] via-[#E5C768] to-[#C08478] px-8 py-4 text-sm font-semibold uppercase tracking-wider text-[#141213] shadow-luxury transition-all hover:scale-[1.02] hover:shadow-luxury-hover active:scale-[0.98] sm:w-auto"
              >
                <Calendar className="h-4 w-4 text-[#141213]" />
                <span>Agendar Horário</span>
              </button>

              <a
                href="#procedimentos"
                className="inline-flex min-h-[52px] w-full items-center justify-center gap-2 rounded-full border border-[#D4AF37]/30 bg-[#1c191a]/90 px-6 py-4 text-xs font-medium uppercase tracking-widest text-pearl transition-all hover:bg-[#272425] sm:w-auto"
              >
                <span>Conhecer os 6 Serviços</span>
                <ChevronDown className="h-3.5 w-3.5 text-gold" />
              </a>
            </div>

            <div className="mt-12 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-xs text-[#FAF7F5]/70">
              <div className="flex items-center gap-1.5">
                <Award className="h-4 w-4 text-gold" />
                <span>Técnica Molde F1 & Gel</span>
              </div>
              <div className="h-1 w-1 rounded-full bg-[#D4AF37]/40" />
              <div className="flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 text-[#C08478]" />
                <span>Ambiente Privativo</span>
              </div>
              <div className="h-1 w-1 rounded-full bg-[#D4AF37]/40" />
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-gold">5.0 ★</span>
                <span>Google Avaliações</span>
              </div>
            </div>
          </div>
        </div>

        {/* ===== Chamada final (aparece quando o vídeo termina) ===== */}
        {!reducedMotion && (
          <div
            ref={outroRef}
            style={{ opacity: 0, pointerEvents: 'none' }}
            className="absolute inset-0 z-10 flex flex-col items-center justify-end px-4 pb-24 text-center sm:pb-28 will-change-[opacity,transform]"
          >
            <p className="mb-5 max-w-md font-serif text-3xl font-light leading-tight text-pearl sm:text-4xl">
              Perfeição em <span className="text-gold-gradient font-normal italic">cada detalhe</span>
            </p>
            <button
              type="button"
              onClick={() => openDorothyChat()}
              className="inline-flex min-h-[52px] items-center justify-center gap-3 rounded-full bg-gradient-to-r from-[#D4AF37] via-[#E5C768] to-[#C08478] px-8 py-4 text-sm font-semibold uppercase tracking-wider text-[#141213] shadow-luxury transition-all hover:scale-[1.02] active:scale-[0.98]"
            >
              <Calendar className="h-4 w-4" />
              <span>Quero agendar meu horário</span>
            </button>
          </div>
        )}
      </div>
    </section>
  );
};
