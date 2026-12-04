import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    // Todas as imagens do site são locais (/public). Antes havia remotePatterns com hostname "**",
    // o que permitia usar o seu site (e a sua cota da Vercel) como proxy de imagens de qualquer domínio.
    formats: ["image/avif", "image/webp"],
  },
};

export default nextConfig;
