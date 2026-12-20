/** Remove telefones e e-mails de textos destinados a log (AGENTS.md §4 / LGPD). */
export function redactPii(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, (match) => {
      if (/^\d{4}-\d{2}-\d{2}\b/.test(match)) return match; // data ISO
      const digits = match.replace(/\D/g, '');
      return digits.length >= 8 ? `***${digits.slice(-2)}` : match;
    });
}

/** Resumo de um erro sem corpo de requisição, conversa ou dados de cliente. */
export function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { name?: string; message?: string; code?: string | number; status?: number; statusCode?: number };
    const status = e.statusCode ?? e.status;
    const parts = [e.name, status ? `HTTP ${status}` : '', e.code ? `code=${e.code}` : '', e.message].filter(Boolean);
    if (parts.length > 0) return redactPii(parts.join(' | ')).slice(0, 400);
  }
  return redactPii(String(error)).slice(0, 400);
}

export function logError(tag: string, error: unknown): void {
  console.error(tag, describeError(error));
}
