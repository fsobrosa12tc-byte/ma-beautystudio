const STUDIO_TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

export interface TemporalAnchorDay {
  offset: number;
  isoDate: string; // YYYY-MM-DD
  brDate: string; // DD/MM/YYYY
  weekday: string; // Ex: Segunda-feira
  shortWeekday: string; // Ex: Seg
  dayOfWeek: number; // 0 (Dom) .. 6 (Sáb)
  compactLabel: string; // Ex: "Seg 14/12/2026"
  label: string; // Ex: "Amanhã: Segunda-feira, 07/12/2026 (2026-12-07)"
}

const SHORT_WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'] as const;

export interface TemporalAnchor {
  timezone: string;
  nowFormatted: string; // Ex: "Domingo, 06/12/2026, 23:55"
  todayIso: string;
  days: TemporalAnchorDay[];
  tableText: string;
}

function capitalize(str: string): string {
  if (!str) return str;
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/** Extrai partes da data/hora no fuso America/Sao_Paulo usando exclusivamente Intl.DateTimeFormat. */
export function getStudioDateParts(date: Date, timeZone = STUDIO_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = map.year;
  const month = map.month;
  const day = map.day;
  const hour = map.hour === '24' ? '00' : map.hour;
  const minute = map.minute;

  const weekdayRaw = new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    weekday: 'long',
  }).format(date);

  const shortWd = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
  }).format(date);
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

  return {
    isoDate: `${year}-${month}-${day}`,
    brDate: `${day}/${month}/${year}`,
    timeHm: `${hour}:${minute}`,
    weekday: capitalize(weekdayRaw),
    dayOfWeek: wdMap[shortWd] ?? 0,
  };
}

/** Formata YYYY-MM-DD como { brDate: "07/12/2026", diaSemana: "Segunda-feira", dayOfWeek: 1 }. */
export function describeStudioYmd(dateYmd: string, timeZone = STUDIO_TIMEZONE) {
  // Meio-dia em -03:00 evita qualquer ambiguidade de borda de dia/fuso.
  const noonUtc = new Date(`${dateYmd}T15:00:00.000Z`);
  const parts = getStudioDateParts(noonUtc, timeZone);
  return {
    brDate: parts.brDate,
    diaSemana: parts.weekday,
    dayOfWeek: parts.dayOfWeek,
  };
}

/**
 * Gera âncora temporal exata em America/Sao_Paulo com data/hora atual e tabela
 * ultra-compacta dos próximos 7 dias para economia de tokens no SYSTEM_PROMPT.
 */
export function buildTemporalAnchor(now = new Date(), timeZone = STUDIO_TIMEZONE): TemporalAnchor {
  const current = getStudioDateParts(now, timeZone);
  const nowFormatted = `${current.weekday}, ${current.brDate}, ${current.timeHm}`;

  // Base em meio-dia UTC do dia atual do estúdio para somar dias sem risco de DST/horário de verão
  const baseNoonUtc = new Date(`${current.isoDate}T15:00:00.000Z`);
  const days: TemporalAnchorDay[] = [];

  for (let offset = 0; offset < 7; offset++) {
    const d = new Date(baseNoonUtc.getTime() + offset * 24 * 60 * 60 * 1000);
    const p = getStudioDateParts(d, timeZone);
    const shortWeekday = SHORT_WEEKDAYS[p.dayOfWeek] ?? 'Dia';
    const compactLabel = `${shortWeekday} ${p.brDate}`;
    const prefix = offset === 0 ? 'Hoje: ' : offset === 1 ? 'Amanhã: ' : '';
    const label = `${prefix}${p.weekday}, ${p.brDate} (${p.isoDate})`;
    days.push({
      offset,
      isoDate: p.isoDate,
      brDate: p.brDate,
      weekday: p.weekday,
      shortWeekday,
      dayOfWeek: p.dayOfWeek,
      compactLabel,
      label,
    });
  }

  return {
    timezone: timeZone,
    nowFormatted,
    todayIso: current.isoDate,
    days,
    tableText: days.map((d) => d.compactLabel).join(' | '),
  };
}
