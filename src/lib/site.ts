/** Endereço oficial do site. Sem domínio próprio, vale o domínio da Vercel que está no ar. */
const DEFAULT_SITE_URL = 'https://ma-beautystudio-theta.vercel.app';

export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || DEFAULT_SITE_URL).trim().replace(/\/+$/, '');
