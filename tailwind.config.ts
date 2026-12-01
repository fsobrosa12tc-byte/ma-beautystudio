import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        background: "#141213", // Preto-carvão aveludado
        charcoal: {
          900: "#141213",
          800: "#1c191a",
          700: "#272425",
          600: "#363234",
        },
        gold: {
          DEFAULT: "#D4AF37", // Dourado Champanhe
          light: "#E5C768",
          dark: "#B39228",
        },
        rose: {
          gold: "#C08478", // Rosé Gold
          light: "#D89E93",
          dark: "#A66D62",
        },
        pearl: {
          DEFAULT: "#FAF7F5", // Off-White perolado
          muted: "#D5D0CC",
        },
      },
      fontFamily: {
        serif: ["var(--font-cormorant)", "Georgia", "serif"],
        sans: ["var(--font-jakarta)", "system-ui", "sans-serif"],
      },
      boxShadow: {
        luxury: "0 10px 30px -10px rgba(212, 175, 55, 0.15)",
        "luxury-hover": "0 20px 40px -15px rgba(212, 175, 55, 0.3)",
      },
    },
  },
  plugins: [],
};

export default config;
