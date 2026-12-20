import type { Metadata } from 'next';
import Link from 'next/link';
import { STUDIO_CONFIG } from '@/lib/constants';

export const metadata: Metadata = {
  title: 'Política de Privacidade | MA Studio Beauty',
  description: 'Como o MA Studio Beauty usa e protege os dados das clientes.',
  alternates: { canonical: '/privacidade' },
};

const SECTIONS: Array<{ title: string; body: string[] }> = [
  {
    title: 'Quem cuida dos seus dados',
    body: [
      `${STUDIO_CONFIG.name}, de ${STUDIO_CONFIG.owner}, com atendimento em ${STUDIO_CONFIG.address}.`,
    ],
  },
  {
    title: 'Que dados usamos',
    body: [
      'Nome, número de WhatsApp, procedimento, data e horário dos seus atendimentos e observações que você informar.',
      'As mensagens trocadas com a Dorothy, nossa concierge de inteligência artificial. No WhatsApp guardamos apenas as 16 mensagens mais recentes de cada conversa. No site, a conversa fica no seu próprio navegador e é descartada após 2 horas sem uso.',
      'Áudios enviados pelo WhatsApp são transformados em texto para a Dorothy entender o pedido. O arquivo de áudio não é guardado por nós.',
      'Para evitar abusos no chat do site, contamos as mensagens por conexão usando um código embaralhado do endereço IP, apagado em poucos dias.',
    ],
  },
  {
    title: 'Para que usamos',
    body: [
      'Agendar, remarcar e cancelar atendimentos; lembrar você do horário; pedir uma avaliação depois do atendimento e avisar quando estiver na época da manutenção.',
      'Se não quiser receber avaliações ou convites de manutenção, escreva “não quero receber convites” pelo WhatsApp.',
    ],
  },
  {
    title: 'Com quem compartilhamos',
    body: [
      'Não vendemos seus dados. Eles passam apenas pelos serviços que fazem o atendimento funcionar: WhatsApp, Google (Agenda e Gemini), Groq (inteligência artificial), Supabase (banco de dados), Vercel e Railway (hospedagem). Alguns deles processam dados fora do Brasil.',
    ],
  },
  {
    title: 'Seus direitos',
    body: [
      'Pela Lei Geral de Proteção de Dados (LGPD) você pode pedir para ver, corrigir ou apagar seus dados, e tirar dúvidas sobre o uso deles.',
    ],
  },
];

export default function PrivacyPage() {
  return (
    <main className="min-h-screen bg-[#141213] px-4 py-12 sm:px-6 sm:py-20">
      <article className="mx-auto max-w-2xl">
        <Link href="/" className="inline-flex min-h-[44px] items-center text-sm text-gold hover:underline">
          ← Voltar ao site
        </Link>
        <h1 className="mt-4 font-serif text-4xl text-pearl sm:text-5xl">Política de Privacidade</h1>
        <p className="mt-3 text-sm text-[#D5D0CC]/70">Atualizada em 20 de dezembro de 2026.</p>
        {SECTIONS.map((section) => (
          <section key={section.title} className="mt-10">
            <h2 className="font-serif text-2xl text-gold">{section.title}</h2>
            {section.body.map((paragraph) => (
              <p key={paragraph} className="mt-3 text-base leading-relaxed text-[#D5D0CC]">
                {paragraph}
              </p>
            ))}
          </section>
        ))}
        <a
          href={`https://wa.me/${STUDIO_CONFIG.whatsappNumber}?text=${encodeURIComponent('Olá! Tenho um pedido sobre os meus dados pessoais.')}`}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-8 inline-flex min-h-[48px] items-center rounded-full border border-[#D4AF37]/40 px-6 text-sm font-medium text-gold hover:bg-[#D4AF37]/10"
        >
          Falar sobre meus dados no WhatsApp
        </a>
      </article>
    </main>
  );
}
