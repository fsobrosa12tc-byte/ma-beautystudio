import type { Metadata } from 'next';
import { Navbar } from '@/components/Navbar';
import { HeroScrollCanvas } from '@/components/HeroScrollCanvas';
import { ServicesCatalog } from '@/components/ServicesCatalog';
import { AboutOwner } from '@/components/AboutOwner';
import { SocialProofAndLocation } from '@/components/SocialProofAndLocation';
import { Footer } from '@/components/Footer';
import { SalonJsonLd } from '@/components/SalonJsonLd';
import { getPublicSchedule } from '@/lib/studio-config';

/** O horário vem do painel: a página é refeita a cada hora e quando a configuração muda. */
export const revalidate = 3600;

export const metadata: Metadata = { alternates: { canonical: '/' } };

export default async function Home() {
  const schedule = await getPublicSchedule();
  return (
    <main className="min-h-screen bg-[#141213] text-[#FAF7F5] relative">
      <SalonJsonLd schedule={schedule} />
      <Navbar />
      <HeroScrollCanvas />
      <ServicesCatalog />
      <AboutOwner />
      <SocialProofAndLocation />
      <Footer schedule={schedule} />
    </main>
  );
}
