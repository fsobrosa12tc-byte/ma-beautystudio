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
