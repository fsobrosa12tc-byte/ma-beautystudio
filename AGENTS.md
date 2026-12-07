# AGENTS.md — Ecossistema Digital MA Studio Beauty (Marks AI)

## 1. Identidade e Arquitetura do Projeto
- **Cliente:** MA Studio Beauty — Maria Aparecida da Silva (Manoel Viana / RS) | Instagram: `@studioma.beauty`
- **Engenharia & Arquitetura:** Marks AI — Engenharia de Software & IA
- **Stack Obrigatória:** Next.js (App Router), TypeScript (strict), Tailwind CSS, GSAP (`ScrollTrigger`) + HTML5 `<canvas>` (sequência WebP), Vercel AI SDK, Google Gemini (`gemini-3.8-flash-lite` com Tool Calling; fallback `gemini-3.8-flash` e Groq Cloud `llama-3.3-70b-versatile` / `llama-3.1-8b-instant`), Groq API (`whisper-large-v3`), Supabase (PostgreSQL + RLS), Vercel Cron Jobs, Evolution API e Google Calendar API (Service Account).

## 2. Regras Restritivas (Guardrails Inegociáveis)
- **Zero Ferramentas Externas de Fluxo:** Proibido usar n8n, Make ou Zapier. Toda lógica de webhook, IA e cron jobs deve residir nas API Routes / Server Actions do Next.js na Vercel com estado persistido no Supabase.
- **Compatibilidade WhatsApp iOS:** Proibido usar botões interativos legados (List Messages / Reply Buttons) da Evolution API. Utilize exclusivamente linguagem natural humanizada e menus numéricos limpos (`1`, `2`, `3`).
- **Mobile-First Absoluto:** Mais de 90% do tráfego vem de smartphones (320px a 428px). Garantir `FCP < 1.2s`, Lighthouse Mobile `> 90` e animação `<canvas>` travada em `60fps` no Safari iOS e Chrome Android.
- **Regra dos 2 Toques:** Da abertura da página até o redirecionamento ao WhatsApp com o serviço escolhido pré-preenchido, a cliente deve realizar no máximo 2 interações.

## 3. Design System Oficial
- **Background Principal:** `#141213` (Preto-carvão aveludado)
- **Acento Primário / Luxo:** `#D4AF37` (Dourado Champanhe)
- **Acento Secundário / Feminilidade:** `#C08478` (Rosé Gold)
- **Tipografia Clara / Contraste:** `#FAF7F5` (Off-White perolado)
- **Tipografia:** Combinação editorial de luxo (serifada para títulos H1/H2 como `Cormorant Garamond` / `Playfair Display` + sans-serif limpa como `Plus Jakarta Sans` / `Inter` para leitura e botões).

## 4. Segurança e LGPD
- Variáveis sensíveis (Service Account JSON, chaves Gemini/Groq, Evolution Token, Supabase Service Role) exclusivamente via `process.env` no servidor.
- Tabelas no Supabase protegidas por Row Level Security (RLS), sem exposição de PII em logs públicos.
