import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import { SITE_URL } from '@/lib/site';
import { DorothyChatWidget } from '@/components/DorothyChatWidget';

// Fontes vindas de pacotes npm com versão fixa: a build não depende mais do Google Fonts responder.
const cormorant = localFont({
  src: '../../node_modules/@fontsource-variable/cormorant-garamond/files/cormorant-garamond-latin-wght-normal.woff2',
  variable: '--font-cormorant',
  weight: '300 700',
  display: 'swap',
  adjustFontFallback: 'Times New Roman',
});

const jakarta = localFont({
  src: '../../node_modules/@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2',
  variable: '--font-jakarta',
  weight: '200 800',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'MA Studio Beauty | Alta Costura em Nail Design em Manoel Viana / RS',
  description:
    'Studio exclusivo de Nail Design, Blindagem, Banho de Gel, Alongamento Molde F1, Soft Gel e Spa dos Pés por Maria Aparecida da Silva em Manoel Viana/RS. Agende seu horário com atendimento personalizado.',
  keywords: [
    'MA Studio Beauty',
    'Maria Aparecida da Silva',
    'Nail Designer Manoel Viana',
    'Alongamento de unhas Manoel Viana',
    'Banho de Gel RS',
    'Molde F1 e Soft Gel',
    'Spa dos Pés Manoel Viana',
    'Esmaltação em Gel Manoel Viana',
    'Manicure Manoel Viana RS',
  ],
  authors: [{ name: 'Maria Aparecida da Silva' }, { name: 'Marks AI' }],
  creator: 'Marks AI',
  publisher: 'MA Studio Beauty',
  metadataBase: new URL(SITE_URL),
  openGraph: {
    type: 'website',
    locale: 'pt_BR',
    url: SITE_URL,
    title: 'MA Studio Beauty | Alta Costura em Nail Design em Manoel Viana / RS',
    description:
      'Experiência sensorial e precisão milimétrica em Nail Design por Maria Aparecida da Silva. Conheça nossos procedimentos e agende online.',
    siteName: 'MA Studio Beauty',
    images: [
      {
        url: '/images/og-image.jpg',
        width: 1200,
        height: 630,
        alt: 'MA Studio Beauty - Maria Aparecida da Silva',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'MA Studio Beauty | Nail Design em Manoel Viana / RS',
    description: 'Alta costura em Nail Design, Alongamentos e Cuidado Sensorial por Maria Aparecida da Silva.',
    images: ['/images/og-image.jpg'],
  },
  robots: {
    index: true,
    follow: true,
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#141213',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR" className={`${cormorant.variable} ${jakarta.variable}`}>
      <body className="min-h-screen bg-[#141213] text-[#FAF7F5] selection:bg-[#D4AF37] selection:text-[#141213]">
        {children}
        <DorothyChatWidget />
      </body>
    </html>
  );
}
