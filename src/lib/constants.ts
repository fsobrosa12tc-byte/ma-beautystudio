export interface OfficialService {
  id: number;
  title: string;
  slug: string;
  category: string;
  durationMinutes: number;
  tagline: string;
  description: string;
  maintenanceEligible: boolean;
  whatsappPreset: string;
  image: string;
  priceEstimate?: string;
}

export const OFFICIAL_SERVICES: OfficialService[] = [
  {
    id: 1,
    title: "Esmaltação Tradicional / Gel",
    slug: "esmaltacao-gel",
    category: "Cuidado & Cor",
    durationMinutes: 60,
    tagline: "Brilho Espelhado & Secagem Imediata",
    description: "Acabamento sofisticado com esmalte em gel de alta durabilidade, brilho espelhado que não descasca e secagem instantânea em cabine LED/UV.",
    maintenanceEligible: false,
    whatsappPreset: "Olá, Maria Aparecida! Gostaria de agendar uma Esmaltação em Gel no MA Studio Beauty.",
    image: "/services/esmaltacao-gel.jpg",
    priceEstimate: "Consulte"
  },
  {
    id: 2,
    title: "Blindagem de Unhas",
    slug: "blindagem",
    category: "Proteção & Fortalecimento",
    durationMinutes: 75,
    tagline: "Escudo Protetor para Unhas Naturais",
    description: "Camada de gel e primer reforçado para nivelamento e proteção mecânica das unhas naturais, prevenindo quebras e lascas com durabilidade de até 20 dias.",
    maintenanceEligible: false,
    whatsappPreset: "Olá! Quero proteger minhas unhas naturais com a Blindagem no MA Studio Beauty.",
    image: "/services/blindagem.jpg",
    priceEstimate: "Consulte"
  },
  {
    id: 3,
    title: "Banho de Gel",
    slug: "banho-de-gel",
    category: "Estrutura & Resistência",
    durationMinutes: 90,
    tagline: "Resistência Máxima no Seu Comprimento Natural",
    description: "Estruturação em gel com ponto de tensão sobre o comprimento natural das unhas, oferecendo resistência superior, brilho vítreo e crescimento saudável.",
    maintenanceEligible: true,
    whatsappPreset: "Olá, Maria! Gostaria de agendar um Banho de Gel para dar firmeza às minhas unhas.",
    image: "/services/banho-gel.jpg",
    priceEstimate: "Consulte"
  },
  {
    id: 4,
    title: "Alongamento Molde F1 e Soft Gel",
    slug: "alongamento-f1-softgel",
    category: "Design & Extensão",
    durationMinutes: 120,
    tagline: "Curvatura Perfeita & Naturalidade Milimétrica",
    description: "Técnica moderna com Molde F1 e Soft Gel que reproduz a leveza e curvatura da unha natural, garantindo acabamento refinado sem excesso de produto.",
    maintenanceEligible: true,
    whatsappPreset: "Olá, Cida! Gostaria de agendar um Alongamento em Molde F1 / Soft Gel no MA Studio Beauty.",
    image: "/services/alongamento-f1.jpg",
    priceEstimate: "Consulte"
  },
  {
    id: 5,
    title: "Manutenção Especializada",
    slug: "manutencao-especializada",
    category: "Renovação & Cuidado",
    durationMinutes: 90,
    tagline: "Reposição Estrutural & Brilho Renovado",
    description: "Manutenção de alto padrão para quem usa Gel, Molde F1 ou Soft Gel: higienização, nivelamento da raiz, reposição de estrutura e renovação do brilho.",
    maintenanceEligible: true,
    whatsappPreset: "Olá! Gostaria de agendar a Manutenção Especializada das minhas unhas no MA Studio Beauty.",
    image: "/services/manutencao.jpg",
    priceEstimate: "Consulte"
  },
  {
    id: 6,
    title: "Plástica e Spa dos Pés",
    slug: "spa-dos-pes",
    category: "Bem-estar & Regeneração",
    durationMinutes: 75,
    tagline: "Toque Aveludado & Renovação Sensorial",
    description: "Tratamento completo para renovação da pele dos pés: hidratação profunda, esfoliação nutritiva e remoção de asperezas, devolvendo maciez e leveza.",
    maintenanceEligible: false,
    whatsappPreset: "Olá, Maria Aparecida! Quero agendar uma sessão de Plástica e Spa dos Pés no MA Studio Beauty.",
    image: "/services/spa-pes.jpg",
    priceEstimate: "Consulte"
  }
];

export const STUDIO_CONFIG = {
  name: "MA Studio Beauty",
  owner: "Maria Aparecida da Silva",
  nickname: "Cida",
  instagram: "@studioma.beauty",
  instagramUrl: "https://instagram.com/studioma.beauty",
  city: "Manoel Viana",
  state: "RS",
  address: "Rua Marcírio Ventura de Matos, 750 - Centro, Manoel Viana - RS, 97640-000",
  googleMapsUrl: "https://maps.app.goo.gl/d9cGdFCcJSsdNcxF8",
  googleReviewUrl: "https://g.page/r/CbJ40kF5vfthEBM/review",
  whatsappNumber: process.env.NEXT_PUBLIC_WHATSAPP_NUMBER || "5555999289056",
  scheduleHours: {
    start: 8, // 08:30 padrão (configurável no painel /admin)
    startMinute: 30,
    end: 19,  // 19:00
    endMinute: 0,
  },
  slotIntervalMinutes: 30,
  minAdvanceHoursSameDayWeekend: 24, // Bloqueio no mesmo dia para sábados e domingos
};
