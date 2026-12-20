/**
 * Normaliza o número digitado para o formato exigido pelo código de pareamento:
 * apenas dígitos, com DDI. 10 ou 11 dígitos são tratados como número brasileiro (prefixo 55).
 * Retorna null se o número não for plausível.
 */
export function normalizePhone(input?: string | null): string | null {
  let digits = (input || '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
  if (digits.startsWith('55')) {
    return digits.length === 12 || digits.length === 13 ? digits : null;
  }
  return digits.length >= 11 && digits.length <= 15 ? digits : null;
}

/**
 * Contas antigas do WhatsApp no Brasil podem estar registradas sem o 9º dígito (12 dígitos).
 * Devolve a variação do número (com ↔ sem o 9) para o usuário tentar se o código não "pegar".
 */
export function alternatePhone(number: string): string | null {
  if (/^55\d{2}9\d{8}$/.test(number)) return number.slice(0, 4) + number.slice(5);
  if (/^55\d{2}[6-9]\d{7}$/.test(number)) return number.slice(0, 4) + '9' + number.slice(4);
  return null;
}

/**
 * Forma em que o WhatsApp costuma ter o número registrado. No Brasil, contas com DDD 31 ou maior
 * ficaram SEM o 9º dígito (JID de 12 dígitos), mesmo que o número seja escrito com o 9. O código de
 * pareamento só funciona para o número exatamente como o WhatsApp o registrou — por isso, para esses
 * DDDs, tentamos primeiro a forma sem o 9 (a forma com o 9 fica como alternativa).
 */
export function preferredPairingNumber(number: string): string {
  const m = number.match(/^55(\d{2})9(\d{8})$/);
  if (m && Number(m[1]) >= 31) return `55${m[1]}${m[2]}`;
  return number;
}

/** DDDs válidos no Brasil (evita tratar número uruguaio/argentino como brasileiro). */
const BR_DDDS = new Set(
  (
    '11 12 13 14 15 16 17 18 19 21 22 24 27 28 31 32 33 34 35 37 38 41 42 43 44 45 46 47 48 49 ' +
    '51 53 54 55 61 62 63 64 65 66 67 68 69 71 73 74 75 77 79 81 82 83 84 85 86 87 88 89 91 92 93 94 95 96 97 98 99'
  ).split(' ')
);

/** DDD da região do estúdio, assumido quando a cliente informa só os 8/9 dígitos locais. */
const DEFAULT_DDD = '55';

interface BrazilianPhone {
  ddd: string;
  last8: string;
  hasDdd: boolean;
}

function parseBrazilianPhone(digits: string): BrazilianPhone | null {
  if (digits.length === 8 || (digits.length === 9 && digits.startsWith('9'))) {
    return { ddd: DEFAULT_DDD, last8: digits.slice(-8), hasDdd: false };
  }
  const local = (digits.length === 12 || digits.length === 13) && digits.startsWith('55') ? digits.slice(2) : digits;
  if (local.length !== 10 && local.length !== 11) return null;
  if (local.length === 11 && local[2] !== '9') return null;
  const ddd = local.slice(0, 2);
  return BR_DDDS.has(ddd) ? { ddd, last8: local.slice(-8), hasDdd: true } : null;
}

export interface PhoneSearchVariants {
  digits: string;
  /** Formas em que o mesmo número pode estar gravado (com e sem o 9º dígito). */
  candidates: string[];
  /** Forma usada para novos cadastros (13 dígitos no Brasil; dígitos originais fora dele). */
  canonical: string;
  /** Filtro `.or()` do Supabase, só com dígitos; vazio quando o número é inválido. */
  orFilter: string;
}

/**
 * Variações do MESMO número (com ↔ sem o 9º dígito). O DDD sempre faz parte da comparação:
 * antes a busca usava só os 8 últimos dígitos e misturava clientes de DDDs diferentes.
 */
export function getPhoneSearchVariants(rawPhone: string): PhoneSearchVariants {
  const digits = (rawPhone || '').replace(/\D/g, '');
  const br = parseBrazilianPhone(digits);
  let candidates: string[] = [];
  if (br) candidates = [`55${br.ddd}9${br.last8}`, `55${br.ddd}${br.last8}`];
  else if (digits.length >= 10 && digits.length <= 15) candidates = [digits];
  return {
    digits,
    candidates,
    canonical: candidates[0] ?? digits,
    orFilter: candidates.map((c) => `telefone.eq.${c}`).join(','),
  };
}

export function phonesMatch(phoneA: string, phoneB: string): boolean {
  const digitsA = (phoneA || '').replace(/\D/g, '');
  const digitsB = (phoneB || '').replace(/\D/g, '');
  if (!digitsA || !digitsB) return false;
  if (digitsA === digitsB) return true;
  const a = parseBrazilianPhone(digitsA);
  const b = parseBrazilianPhone(digitsB);
  if (!a || !b || a.last8 !== b.last8) return false;
  return !a.hasDdd || !b.hasDdd || a.ddd === b.ddd;
}

/** Só os 2 últimos dígitos, para logs (AGENTS.md §4: sem PII em logs). */
export function maskPhone(phone: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  return digits ? `***${digits.slice(-2)}` : '(sem número)';
}
