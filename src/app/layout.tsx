import type { Metadata, Viewport } from 'next';
import { Cormorant_Garamond, Plus_Jakarta_Sans } from 'next/font/google';
import './globals.css';
import { STUDIO_CONFIG } from '@/lib/constants';
import { DorothyChatWidget } from '@/components/DorothyChatWidget';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://mastudiobeauty.com.br';

const cormorant = Cormorant_Garamond({
  subsets: ['latin'],
  variable: '--font-cormorant',
  weight: ['400', '500', '600', '700'],
  display: 'swap',
});

const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  variable: '--font-jakarta',
  weight: ['300', '400', '500', '600', '700'],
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
  // REQ-03: Injeção de Schema JSON-LD (BeautySalon)
  const salonJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BeautySalon',
    name: 'MA Studio Beauty',
    image: `${SITE_URL}/images/og-image.jpg`,
    '@id': `${SITE_URL}/#salon`,
    url: SITE_URL,
    telephone: `+${STUDIO_CONFIG.whatsappNumber}`,
    priceRange: '$$',
    address: {
      '@type': 'PostalAddress',
      streetAddress: 'Rua Marcírio Ventura de Matos, 750 - Centro',
      addressLocality: 'Manoel Viana',
      addressRegion: 'RS',
      postalCode: '97640-000',
      addressCountry: 'BR',
    },
    geo: {
      '@type': 'GeoCoordinates',
      latitude: -29.5888,
      longitude: -55.4831,
    },
    openingHoursSpecification: [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
        opens: '08:00',
        closes: '19:00',
      },
    ],
    sameAs: [
      'https://instagram.com/studioma.beauty',
      STUDIO_CONFIG.googleReviewUrl,
    ],
    founder: {
      '@type': 'Person',
      name: 'Maria Aparecida da Silva',
      jobTitle: 'Nail Designer & Especialista em Estética de Unhas',
    },
    hasOfferCatalog: {
      '@type': 'OfferCatalog',
      name: 'Catálogo de Serviços Oficiais MA Studio Beauty',
      itemListElement: [
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Esmaltação Tradicional / Gel',
            description: 'Acabamento sofisticado com esmalte em gel de alta durabilidade e brilho espelhado.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Blindagem de Unhas',
            description: 'Proteção mecânica e fortalecimento de unhas naturais contra quebras.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Banho de Gel',
            description: 'Estruturação em gel com ponto de tensão sobre o comprimento natural.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Alongamento Molde F1 e Soft Gel',
            description: 'Extensão milimétrica com curvatura anatômica e leveza superior.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Manutenção Especializada',
            description: 'Nivelamento e renovação estrutural para unhas em Gel, Molde F1 e Soft Gel.',
          },
        },
        {
          '@type': 'Offer',
          itemOffered: {
            '@type': 'Service',
            name: 'Plástica e Spa dos Pés',
            description: 'Tratamento regenerativo com esfoliação e hidratação profunda dos pés.',
          },
        },
      ],
    },
  };

  return (
    <html lang="pt-BR" className={`${cormorant.variable} ${jakarta.variable}`}>
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(salonJsonLd) }}
        />
      </head>
      <body className="min-h-screen bg-[#141213] text-[#FAF7F5] selection:bg-[#D4AF37] selection:text-[#141213]">
        {children}
        <DorothyChatWidget />
      </body>
    </html>
  );
}
