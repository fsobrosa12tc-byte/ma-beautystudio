export interface CatalogServiceItem {
  nome: string;
  slug: string;
  duracaoMinutos: number;
  precoBase: number | null;
  elegivelManutencao: boolean;
}

export function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Localiza um serviço pelo nome ou slug. Só devolve resultado quando é inequívoco.
 * Textos curtos ou só numéricos ("1", "2") são opções de menu, nunca nome de serviço
 * (antes "1" casava com "Alongamento Molde F1").
 */
export function findCatalogService<T extends { nome: string; slug: string }>(
  catalog: T[],
  requested?: string
): T | null {
  const wanted = normalizeText(requested || '');
  if (!/[a-z].*[a-z].*[a-z]/.test(wanted)) return null;

  const exact = catalog.find((s) => normalizeText(s.nome) === wanted || s.slug === wanted);
  if (exact) return exact;

  const partial = catalog.filter((s) => {
    const nome = normalizeText(s.nome);
    return nome.includes(wanted) || wanted.includes(nome);
  });
  if (partial.length === 1) return partial[0];

  const tokens = wanted.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
  const byToken = catalog.filter((s) => tokens.some((t) => normalizeText(s.nome).includes(t)));
  return byToken.length === 1 ? byToken[0] : null;
}
