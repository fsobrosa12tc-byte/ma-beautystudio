import { Navbar } from '@/components/Navbar';
import { HeroScrollCanvas } from '@/components/HeroScrollCanvas';
import { ServicesCatalog } from '@/components/ServicesCatalog';
import { AboutOwner } from '@/components/AboutOwner';
import { SocialProofAndLocation } from '@/components/SocialProofAndLocation';
import { FloatingWhatsApp } from '@/components/FloatingWhatsApp';
import { Footer } from '@/components/Footer';

export default function Home() {
  return (
    <main className="min-h-screen bg-[#141213] text-[#FAF7F5] relative">
      <Navbar />
      <HeroScrollCanvas />
      <ServicesCatalog />
      <AboutOwner />
      <SocialProofAndLocation />
      <FloatingWhatsApp />
      <Footer />
    </main>
  );
}
