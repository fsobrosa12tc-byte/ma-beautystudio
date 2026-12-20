import React from 'react';
import { OFFICIAL_SERVICES, STUDIO_CONFIG } from '@/lib/constants';
import { SITE_URL } from '@/lib/site';
import type { StudioScheduleConfig } from '@/lib/studio-config';

/** REQ-03: dados estruturados (BeautySalon) para a busca local do Google. */
export const SalonJsonLd: React.FC<{ schedule: StudioScheduleConfig }> = ({ schedule }) => {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'BeautySalon',
    '@id': `${SITE_URL}/#salon`,
    name: STUDIO_CONFIG.name,
    image: `${SITE_URL}/images/og-image.jpg`,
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
    geo: { '@type': 'GeoCoordinates', latitude: -29.5888, longitude: -55.4831 },
    openingHoursSpecification: {
      '@type': 'OpeningHoursSpecification',
      dayOfWeek: [
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        ...(schedule.liberarSabado ? ['Saturday'] : []),
        ...(schedule.liberarDomingo ? ['Sunday'] : []),
      ],
      opens: schedule.horarioInicio,
      closes: schedule.horarioFim,
    },
    sameAs: [STUDIO_CONFIG.instagramUrl],
    founder: {
      '@type': 'Person',
      name: STUDIO_CONFIG.owner,
      jobTitle: 'Nail Designer & Especialista em Estética de Unhas',
    },
    hasOfferCatalog: {
      '@type': 'OfferCatalog',
      name: 'Catálogo de Serviços Oficiais MA Studio Beauty',
      itemListElement: OFFICIAL_SERVICES.map((s) => ({
        '@type': 'Offer',
        itemOffered: { '@type': 'Service', name: s.title, description: s.description },
      })),
    },
  };
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }}
    />
  );
};
