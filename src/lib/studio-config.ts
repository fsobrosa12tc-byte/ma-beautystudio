import type { SupabaseClient } from '@supabase/supabase-js';
import { logError } from './log-safe';
import { getSupabaseServerClient } from './supabase';

export interface StudioScheduleConfig {
  liberarSabado: boolean;
  liberarDomingo: boolean;
  horarioInicio: string; // HH:mm (ex: '08:30')
  horarioFim: string; // HH:mm (ex: '19:00')
  intervaloMinutos: number;
}

export const DEFAULT_STUDIO_SCHEDULE_CONFIG: StudioScheduleConfig = {
  liberarSabado: false,
  liberarDomingo: false,
  horarioInicio: '08:30',
  horarioFim: '19:00',
  intervaloMinutos: 30,
};

const FALLBACK_SESSION_KEY = '__studio_config__';

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    /relation .* does not exist|could not find the table/i.test(error.message || '')
  );
}

function sanitizeTime(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return fallback;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function normalizeRow(raw: Record<string, unknown> | null | undefined): StudioScheduleConfig {
  if (!raw) return { ...DEFAULT_STUDIO_SCHEDULE_CONFIG };
  const intervalo = Number(raw.intervalo_minutos ?? raw.intervaloMinutos);
  return {
    liberarSabado: Boolean(raw.liberar_sabado ?? raw.liberarSabado ?? false),
    liberarDomingo: Boolean(raw.liberar_domingo ?? raw.liberarDomingo ?? false),
    horarioInicio: sanitizeTime(raw.horario_inicio ?? raw.horarioInicio, DEFAULT_STUDIO_SCHEDULE_CONFIG.horarioInicio),
    horarioFim: sanitizeTime(raw.horario_fim ?? raw.horarioFim, DEFAULT_STUDIO_SCHEDULE_CONFIG.horarioFim),
    intervaloMinutos: Number.isFinite(intervalo) && intervalo >= 10 && intervalo <= 120 ? intervalo : 30,
  };
}

/**
 * Lê a configuração operacional do estúdio (Sábados, Domingos e expediente) no Supabase.
 * Caso a Migration 003 ainda não tenha sido aplicada, usa fallback persistente em chat_sessions.
 */
export async function getStudioScheduleConfig(client?: SupabaseClient): Promise<StudioScheduleConfig> {
  const supabase = client ?? getSupabaseServerClient();

  const { data, error } = await supabase
    .from('configuracoes_estudio')
    .select('liberar_sabado, liberar_domingo, horario_inicio, horario_fim, intervalo_minutos')
    .eq('id', 1)
    .maybeSingle();

  if (!error && data) {
    return normalizeRow(data as Record<string, unknown>);
  }

  if (error && !isMissingTableError(error)) {
    logError('[STUDIO CONFIG] Erro ao ler configuracoes_estudio:', error);
  }

  const { data: fallbackRow } = await supabase
    .from('chat_sessions')
    .select('contexto_atual')
    .eq('telefone', FALLBACK_SESSION_KEY)
    .maybeSingle();

  const ctx = (fallbackRow?.contexto_atual as Record<string, unknown> | null) || null;
  return normalizeRow(ctx);
}

/**
 * Atualiza a configuração operacional do estúdio no Supabase.
 */
export async function updateStudioScheduleConfig(
  patch: Partial<StudioScheduleConfig>,
  client?: SupabaseClient
): Promise<StudioScheduleConfig> {
  const supabase = client ?? getSupabaseServerClient();
  const current = await getStudioScheduleConfig(supabase);

  const next: StudioScheduleConfig = {
    liberarSabado: typeof patch.liberarSabado === 'boolean' ? patch.liberarSabado : current.liberarSabado,
    liberarDomingo: typeof patch.liberarDomingo === 'boolean' ? patch.liberarDomingo : current.liberarDomingo,
    horarioInicio: patch.horarioInicio ? sanitizeTime(patch.horarioInicio, current.horarioInicio) : current.horarioInicio,
    horarioFim: patch.horarioFim ? sanitizeTime(patch.horarioFim, current.horarioFim) : current.horarioFim,
    intervaloMinutos:
      typeof patch.intervaloMinutos === 'number' && patch.intervaloMinutos >= 10 && patch.intervaloMinutos <= 120
        ? patch.intervaloMinutos
        : current.intervaloMinutos,
  };

  const dbPayload = {
    id: 1,
    liberar_sabado: next.liberarSabado,
    liberar_domingo: next.liberarDomingo,
    horario_inicio: next.horarioInicio,
    horario_fim: next.horarioFim,
    intervalo_minutos: next.intervaloMinutos,
  };

  const { error } = await supabase
    .from('configuracoes_estudio')
    .upsert(dbPayload, { onConflict: 'id' });

  if (!error) return next;

  if (!isMissingTableError(error)) {
    throw new Error(`Falha ao salvar configurações do estúdio: ${error.message}`);
  }

  const { error: fallbackErr } = await supabase.from('chat_sessions').upsert(
    {
      telefone: FALLBACK_SESSION_KEY,
      ia_pausada_ate: null,
      contexto_atual: dbPayload,
    },
    { onConflict: 'telefone' }
  );

  if (fallbackErr) {
    throw new Error(`Falha ao salvar configurações (fallback): ${fallbackErr.message}`);
  }

  return next;
}

/** Horário de funcionamento para o site, no mesmo formato que a Dorothy usa para agendar. */
export async function getPublicSchedule(): Promise<StudioScheduleConfig> {
  try {
    return await getStudioScheduleConfig();
  } catch (error) {
    logError('[STUDIO CONFIG] Horário padrão usado no site:', error);
    return DEFAULT_STUDIO_SCHEDULE_CONFIG;
  }
}

export function describeOpeningDays({ liberarSabado, liberarDomingo }: StudioScheduleConfig): string {
  if (liberarSabado && liberarDomingo) return 'Todos os dias';
  if (liberarSabado) return 'Segunda a Sábado';
  return liberarDomingo ? 'Segunda a Sexta e Domingo' : 'Segunda a Sexta';
}
