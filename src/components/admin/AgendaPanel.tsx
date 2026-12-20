'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Edit3,
  Loader2,
  Lock,
  MessageCircle,
  RefreshCw,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { createSupabaseBrowserClient } from '@/lib/supabase-browser';

type Status = 'confirmado' | 'cancelado' | 'concluido';

interface Agendamento {
  id: string;
  inicio: string;
  fim: string;
  status: Status;
  lembrete24h: boolean;
  lembrete2h: boolean;
  observacoes: string | null;
  clienteNome: string;
  clienteTelefone: string;
  servico: string;
}

interface Bloqueio {
  id: string;
  inicio: string;
  fim: string;
  titulo: string;
}

interface StudioConfigState {
  liberarSabado: boolean;
  liberarDomingo: boolean;
  horarioInicio: string;
  horarioFim: string;
  intervaloMinutos: number;
}

interface ServiceOption {
  nome: string;
  duracaoMinutos: number;
}

const TZ = 'America/Sao_Paulo';
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MONTH_NAMES = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

const STATUS_STYLE: Record<Status, { label: string; cls: string }> = {
  confirmado: { label: 'Confirmado', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30' },
  cancelado: { label: 'Cancelado', cls: 'bg-red-500/15 text-red-300 border-red-400/30' },
  concluido: { label: 'Concluído', cls: 'bg-sky-500/15 text-sky-300 border-sky-400/30' },
};

const DEFAULT_CONFIG: StudioConfigState = {
  liberarSabado: false,
  liberarDomingo: false,
  horarioInicio: '08:30',
  horarioFim: '19:00',
  intervaloMinutos: 30,
};

const todayYmdInStudio = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });

const hm = (iso: string) =>
  new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: TZ });

const ymdOfIso = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });

const dayLabelPt = (ymd: string) => {
  const noon = new Date(`${ymd}T15:00:00.000Z`);
  return noon.toLocaleDateString('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: TZ,
  });
};

const shiftMonth = (ym: string, delta: number) => {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

const toIsoWithStudioOffset = (ymd: string, hmStr: string) => `${ymd}T${hmStr}:00-03:00`;

const parseMinutes = (hmStr: string) => {
  const [h, m] = hmStr.split(':').map(Number);
  return h * 60 + m;
};

const formatMinutes = (mins: number) =>
  `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

const toWhatsAppUrl = (phone: string) => {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return '';
  const withCountry = digits.startsWith('55') ? digits : `55${digits}`;
  return `https://wa.me/${withCountry}`;
};

export const AgendaPanel: React.FC = () => {
  const todayIso = useMemo(() => todayYmdInStudio(), []);
  const [month, setMonth] = useState<string>(() => todayIso.slice(0, 7));
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [config, setConfig] = useState<StudioConfigState>(DEFAULT_CONFIG);
  const [servicos, setServicos] = useState<ServiceOption[]>([]);
  const [items, setItems] = useState<Agendamento[]>([]);
  const [blocks, setBlocks] = useState<Bloqueio[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [savingConfig, setSavingConfig] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [calendarOffline, setCalendarOffline] = useState(false);
  const [editing, setEditing] = useState<{
    id: string;
    nome: string;
    telefone: string;
    servico: string;
    data: string;
    horario: string;
  } | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const monthRef = useRef(month);
  monthRef.current = month;
  const modalBodyRef = useRef<HTMLDivElement>(null);

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToast({ type, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  // Fechar modal com tecla Esc
  useEffect(() => {
    if (!selectedDay) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedDay(null);
        setEditing(null);
        setConfirmCancelId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedDay]);

  const closeModal = () => {
    setSelectedDay(null);
    setEditing(null);
    setConfirmCancelId(null);
  };

  const load = useCallback(async (targetMonth: string, silent = false) => {
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await fetch(`/api/admin/agenda?month=${targetMonth}`, { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        window.location.href = '/admin/login?error=403';
        return;
      }
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao carregar a agenda');
      setItems(json.agendamentos || []);
      setBlocks(json.bloqueios || []);
      setCalendarOffline(json.googleAgendaDisponivel === false);
      if (json.config) setConfig(json.config);
      if (json.servicos) setServicos(json.servicos);
      setLastUpdated(
        new Date().toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          timeZone: TZ,
        })
      );
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Falha ao carregar a agenda');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(month, false);
  }, [month, load]);

  // Atualização automática: Supabase Realtime (agendamentos + configuracoes_estudio) + polling 30s
  useEffect(() => {
    const supabase = createSupabaseBrowserClient();
    const channel = supabase
      .channel('admin-agenda-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agendamentos' }, () => {
        void load(monthRef.current, true);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'configuracoes_estudio' }, () => {
        void load(monthRef.current, true);
      })
      .subscribe();

    const timer = setInterval(() => {
      void load(monthRef.current, true);
    }, 30000);

    return () => {
      clearInterval(timer);
      void supabase.removeChannel(channel);
    };
  }, [load]);

  const toggleWeekend = async (field: 'liberarSabado' | 'liberarDomingo') => {
    const nextValue = !config[field];
    setSavingConfig(field);
    setConfig((prev) => ({ ...prev, [field]: nextValue }));
    try {
      const res = await fetch('/api/admin/agenda', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'update_config', [field]: nextValue }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao salvar configuração');
      if (json.config) setConfig(json.config);
      showToast(
        'success',
        `${field === 'liberarSabado' ? 'Sábados' : 'Domingos'} ${nextValue ? 'liberados' : 'bloqueados'} com sucesso.`
      );
    } catch (e: unknown) {
      setConfig((prev) => ({ ...prev, [field]: !nextValue }));
      showToast('error', e instanceof Error ? e.message : 'Falha ao atualizar funcionamento');
    } finally {
      setSavingConfig(null);
    }
  };

  const handleConfirmCancel = async (ag: Agendamento) => {
    setBusyId(ag.id);
    try {
      const res = await fetch(`/api/admin/agenda?id=${encodeURIComponent(ag.id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agendamentoId: ag.id, motivo: 'Cancelado pelo painel /admin' }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao cancelar agendamento');
      setConfirmCancelId(null);
      if (editing?.id === ag.id) setEditing(null);
      await load(month, true);
      showToast('success', `Agendamento de ${ag.clienteNome} cancelado e horário liberado.`);
    } catch (e: unknown) {
      showToast('error', e instanceof Error ? e.message : 'Falha ao cancelar agendamento');
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenEdit = (ag: Agendamento) => {
    setConfirmCancelId(null);
    setEditing({
      id: ag.id,
      nome: ag.clienteNome,
      telefone: ag.clienteTelefone,
      servico: ag.servico,
      data: ymdOfIso(ag.inicio),
      horario: hm(ag.inicio),
    });
    modalBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setBusyId(editing.id);
    try {
      const res = await fetch('/api/admin/agenda', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'edit_appointment',
          agendamentoId: editing.id,
          novoNomeCliente: editing.nome,
          novoTelefone: editing.telefone,
          novoServicoNome: editing.servico,
          novaData: editing.data,
          novoHorario: editing.horario,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao salvar alterações');
      const editedName = editing.nome;
      setEditing(null);
      await load(month, true);
      showToast('success', `Agendamento de ${editedName} atualizado no Supabase e Google Calendar.`);
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Falha ao salvar alterações');
    } finally {
      setBusyId(null);
    }
  };

  const handleMonthChange = (delta: number) => {
    setMonth((prev) => shiftMonth(prev, delta));
    closeModal();
  };

  const handleGoToday = () => {
    setMonth(todayIso.slice(0, 7));
    setSelectedDay(todayIso);
  };

  const [yearNum, monthNum] = month.split('-').map(Number);
  const monthTitle = `${MONTH_NAMES[(monthNum || 1) - 1]} ${yearNum}`;

  const calendarCells = useMemo(() => {
    const firstWeekday = new Date(Date.UTC(yearNum, monthNum - 1, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
    const cells: Array<{
      ymd: string | null;
      dayNumber?: number;
      weekday?: number;
      isOpen?: boolean;
    }> = [];

    for (let i = 0; i < firstWeekday; i++) {
      cells.push({ ymd: null });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const ymd = `${month}-${String(d).padStart(2, '0')}`;
      const weekday = new Date(Date.UTC(yearNum, monthNum - 1, d)).getUTCDay();
      const isOpen =
        weekday === 6 ? config.liberarSabado : weekday === 0 ? config.liberarDomingo : true;
      cells.push({ ymd, dayNumber: d, weekday, isOpen });
    }
    return cells;
  }, [yearNum, monthNum, month, config.liberarSabado, config.liberarDomingo]);

  // Agrupa agendamentos ativos, cancelados e bloqueios por dia (YYYY-MM-DD)
  const dayDataMap = useMemo(() => {
    const map: Record<
      string,
      { active: Agendamento[]; cancelled: Agendamento[]; blocks: Bloqueio[] }
    > = {};

    const ensure = (ymd: string) => {
      if (!map[ymd]) map[ymd] = { active: [], cancelled: [], blocks: [] };
      return map[ymd];
    };

    for (const ag of items) {
      const ymd = ymdOfIso(ag.inicio);
      if (ag.status === 'cancelado') ensure(ymd).cancelled.push(ag);
      else ensure(ymd).active.push(ag);
    }

    for (const bl of blocks) {
      const startMs = new Date(bl.inicio).getTime();
      const endMs = new Date(bl.fim).getTime();
      for (const cell of calendarCells) {
        if (!cell.ymd) continue;
        const dStart = new Date(toIsoWithStudioOffset(cell.ymd, '00:00')).getTime();
        const dEnd = new Date(toIsoWithStudioOffset(cell.ymd, '23:59')).getTime() + 59999;
        if (startMs < dEnd && endMs > dStart) {
          ensure(cell.ymd).blocks.push(bl);
        }
      }
    }

    return map;
  }, [items, blocks, calendarCells]);

  const selectedDayOpen = useMemo(() => {
    if (!selectedDay) return true;
    const [y, m, d] = selectedDay.split('-').map(Number);
    const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return wd === 6 ? config.liberarSabado : wd === 0 ? config.liberarDomingo : true;
  }, [selectedDay, config.liberarSabado, config.liberarDomingo]);

  const selectedDayEntries = useMemo(() => {
    if (!selectedDay) return { active: [], cancelled: [], blocks: [] };
    return dayDataMap[selectedDay] || { active: [], cancelled: [], blocks: [] };
  }, [selectedDay, dayDataMap]);

  // Constrói a grade horária do dia selecionado sem duplicar cards em slots intermediários
  const hourlySlots = useMemo(() => {
    if (!selectedDay) return [];
    const startMin = parseMinutes(config.horarioInicio);
    const endMin = parseMinutes(config.horarioFim);
    const step = config.intervaloMinutos || 30;
    const seenPrimaryAgIds = new Set<string>();
    const seenPrimaryBlockIds = new Set<string>();

    const slots: Array<{
      time: string;
      agendamento?: Agendamento;
      isContinuationAg?: boolean;
      bloqueio?: Bloqueio;
      isContinuationBlock?: boolean;
    }> = [];

    for (let m = startMin; m < endMin; m += step) {
      const timeStr = formatMinutes(m);
      const slotStartMs = new Date(toIsoWithStudioOffset(selectedDay, timeStr)).getTime();
      const slotEndMs = slotStartMs + step * 60 * 1000;

      const agMatch = selectedDayEntries.active.find((ag) => {
        const s = new Date(ag.inicio).getTime();
        const e = new Date(ag.fim).getTime();
        return s < slotEndMs && e > slotStartMs;
      });

      if (agMatch) {
        const isFirstAppearance = !seenPrimaryAgIds.has(agMatch.id);
        seenPrimaryAgIds.add(agMatch.id);
        slots.push({
          time: timeStr,
          agendamento: agMatch,
          isContinuationAg: !isFirstAppearance,
        });
        continue;
      }

      const blMatch = selectedDayEntries.blocks.find((bl) => {
        const s = new Date(bl.inicio).getTime();
        const e = new Date(bl.fim).getTime();
        return s < slotEndMs && e > slotStartMs;
      });

      if (blMatch) {
        const isFirstBlock = !seenPrimaryBlockIds.has(blMatch.id);
        seenPrimaryBlockIds.add(blMatch.id);
        slots.push({
          time: timeStr,
          bloqueio: blMatch,
          isContinuationBlock: !isFirstBlock,
        });
        continue;
      }

      slots.push({ time: timeStr });
    }

    return slots;
  }, [config, selectedDay, selectedDayEntries]);

  return (
    <section aria-labelledby="agenda-title" className="space-y-6">
      {/* Cabeçalho + Botão Atualizar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="agenda-title" className="font-serif text-lg text-[#FAF7F5] flex items-center gap-2">
            <CalendarDays className="w-4 h-4 text-[#D4AF37]" /> Agenda em Tempo Real — MA Studio Beauty
          </h2>
          {lastUpdated && (
            <p className="text-[11px] text-[#D5D0CC]/60 mt-0.5">
              Atualização automática ativa • Última sincronização: {lastUpdated}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => load(month, true)}
          disabled={loading || refreshing}
          className="min-h-[44px] px-3.5 inline-flex items-center gap-2 rounded-xl border border-[#D4AF37]/30 bg-[#1c191a] text-xs font-medium text-[#D4AF37] hover:border-[#D4AF37] disabled:opacity-60 transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>Atualizar</span>
        </button>
      </div>

      {calendarOffline && (
        <p role="alert" className="rounded-xl px-4 py-2.5 text-xs border bg-amber-500/10 border-amber-400/35 text-amber-200">
          O Google Agenda não respondeu: os compromissos criados direto nele não aparecem abaixo. Toque em Atualizar em
          alguns instantes.
        </p>
      )}

      {/* Toast global discreto */}
      {toast && !selectedDay && (
        <div
          role="status"
          className={`rounded-xl px-4 py-2.5 text-xs border flex items-center gap-2 ${
            toast.type === 'success'
              ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
              : 'bg-red-500/15 border-red-400/35 text-red-200'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{toast.text}</span>
        </div>
      )}

      {/* Chaves de Funcionamento no Fim de Semana (Persistido no Supabase) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {(
          [
            { field: 'liberarSabado', label: 'Liberar Sábados' },
            { field: 'liberarDomingo', label: 'Liberar Domingos' },
          ] as const
        ).map(({ field, label }) => {
          const active = config[field];
          const busy = savingConfig === field;
          return (
            <div
              key={field}
              className="rounded-2xl border border-[#D4AF37]/25 bg-[#1c191a]/80 p-4 flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-[#FAF7F5] flex items-center gap-1.5">
                  {active ? (
                    <Unlock className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Lock className="w-3.5 h-3.5 text-[#D4AF37]/70" />
                  )}
                  {label}
                </p>
                <p className={`text-xs mt-0.5 ${active ? 'text-emerald-300' : 'text-[#D5D0CC]/70'}`}>
                  {active ? `Ativo (${config.horarioInicio} às ${config.horarioFim})` : 'Bloqueado'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={active}
                aria-label={label}
                disabled={busy}
                onClick={() => toggleWeekend(field)}
                className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors ${
                  active
                    ? 'bg-emerald-500/80 border-emerald-400'
                    : 'bg-[#141213] border-[#D4AF37]/40'
                } disabled:opacity-60`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full transition-transform ${
                    active ? 'translate-x-6 bg-[#FAF7F5]' : 'translate-x-1 bg-[#D4AF37]'
                  }`}
                />
              </button>
            </div>
          );
        })}
      </div>

      {/* Calendário Mensal Interativo */}
      <div className="rounded-2xl border border-[#D4AF37]/25 bg-[#1c191a]/70 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleMonthChange(-1)}
              className="min-h-[40px] px-3 rounded-xl border border-[#272425] bg-[#141213] text-xs text-[#D5D0CC] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] inline-flex items-center gap-1"
            >
              <ChevronLeft className="w-4 h-4" />
              <span className="hidden sm:inline">Mês Anterior</span>
            </button>
            <h3 className="font-serif text-base sm:text-lg text-[#D4AF37] px-2">{monthTitle}</h3>
            <button
              type="button"
              onClick={() => handleMonthChange(1)}
              className="min-h-[40px] px-3 rounded-xl border border-[#272425] bg-[#141213] text-xs text-[#D5D0CC] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] inline-flex items-center gap-1"
            >
              <span className="hidden sm:inline">Próximo Mês</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleGoToday}
            className="min-h-[40px] px-3 rounded-xl border border-[#D4AF37]/40 bg-[#D4AF37]/10 text-xs font-medium text-[#D4AF37] hover:bg-[#D4AF37]/20"
          >
            Hoje
          </button>
        </div>

        <p className="text-[11px] text-[#D5D0CC]/65">
          Toque em qualquer dia do calendário para abrir a agenda detalhada horário a horário.
        </p>

        {loading && (
          <div className="flex items-center gap-2 text-sm text-[#D5D0CC] py-6">
            <Loader2 className="w-4 h-4 animate-spin" /> Carregando calendário…
          </div>
        )}

        {error && (
          <p className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2">{error}</p>
        )}

        {!loading && (
          <div>
            <div className="grid grid-cols-7 gap-1 sm:gap-2 mb-1.5 text-center">
              {WEEKDAYS.map((wd) => (
                <div key={wd} className="text-[11px] uppercase tracking-wider text-[#C08478] font-medium py-1">
                  {wd}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-1 sm:gap-2">
              {calendarCells.map((cell, idx) => {
                if (!cell.ymd) {
                  return <div key={`empty-${idx}`} className="min-h-[68px] sm:min-h-[92px] rounded-xl bg-[#141213]/30" />;
                }

                const dayInfo = dayDataMap[cell.ymd] || { active: [], cancelled: [], blocks: [] };
                const totalCount = dayInfo.active.length + dayInfo.blocks.length;
                const isSelected = cell.ymd === selectedDay;
                const isToday = cell.ymd === todayIso;

                return (
                  <button
                    key={cell.ymd}
                    type="button"
                    onClick={() => {
                      setEditing(null);
                      setConfirmCancelId(null);
                      setSelectedDay(cell.ymd!);
                    }}
                    className={`min-h-[68px] sm:min-h-[92px] rounded-xl border p-1.5 sm:p-2 text-left flex flex-col justify-between transition ${
                      isSelected
                        ? 'border-[#D4AF37] bg-[#D4AF37]/15 ring-1 ring-[#D4AF37]/60'
                        : cell.isOpen
                        ? 'border-[#272425] bg-[#141213]/90 hover:border-[#D4AF37]/40'
                        : 'border-[#272425]/60 bg-[#141213]/40 opacity-75 hover:border-[#D4AF37]/30'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 w-full">
                      <span
                        className={`text-xs sm:text-sm font-semibold ${
                          isToday
                            ? 'text-[#141213] bg-[#D4AF37] px-1.5 py-0.5 rounded-md'
                            : isSelected
                            ? 'text-[#D4AF37]'
                            : 'text-[#FAF7F5]'
                        }`}
                      >
                        {cell.dayNumber}
                      </span>
                      <span
                        title={cell.isOpen ? 'Aberto' : 'Bloqueado (Fim de semana)'}
                        className={`h-2 w-2 rounded-full shrink-0 ${
                          cell.isOpen ? 'bg-emerald-400' : 'bg-stone-500'
                        }`}
                      />
                    </div>

                    <div className="space-y-0.5 w-full">
                      <p className="text-[9px] sm:text-[10px] text-[#D5D0CC]/60 truncate">
                        {cell.isOpen ? `${config.horarioInicio}–${config.horarioFim}` : 'Bloqueado'}
                      </p>

                      {totalCount > 0 ? (
                        <div className="space-y-0.5">
                          <span className="inline-block text-[9px] sm:text-[10px] font-medium px-1.5 py-0.5 rounded bg-[#D4AF37]/20 text-[#D4AF37]">
                            {totalCount} {totalCount === 1 ? 'item' : 'itens'}
                          </span>
                          <div className="hidden sm:block space-y-0.5">
                            {dayInfo.active.slice(0, 2).map((a) => (
                              <p key={a.id} className="text-[10px] text-[#FAF7F5]/85 truncate">
                                {hm(a.inicio)} {a.clienteNome.split(' ')[0]}
                              </p>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <p className="hidden sm:block text-[10px] text-emerald-300/60">
                          {cell.isOpen ? 'Livre' : 'Fechado'}
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Modal Flutuante Profissional com Tela Ofuscada ao Clicar no Dia */}
      {selectedDay && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-day-title"
          onClick={closeModal}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-3xl max-h-[88vh] flex flex-col bg-[#141213] border border-[#D4AF37]/30 rounded-2xl shadow-2xl shadow-black/80 overflow-hidden"
          >
            {/* Cabeçalho Fixo do Modal */}
            <div className="px-6 py-4 border-b border-stone-800/80 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[10px] font-semibold tracking-[0.2em] text-[#D4AF37] uppercase">
                  AGENDA DO DIA
                </p>
                <h3 id="modal-day-title" className="text-lg font-bold text-stone-100 capitalize truncate">
                  {dayLabelPt(selectedDay)}
                </h3>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <span
                  className={`text-xs px-3 py-1 rounded-full border font-medium ${
                    selectedDayOpen
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
                      : 'bg-amber-500/15 text-amber-300 border-amber-400/35'
                  }`}
                >
                  {selectedDayOpen ? `Aberto • ${config.horarioInicio} às ${config.horarioFim}` : 'Dia Bloqueado'}
                </span>
                <button
                  type="button"
                  onClick={closeModal}
                  aria-label="Fechar modal"
                  className="w-9 h-9 rounded-xl border border-stone-800 bg-[#1c191a] text-stone-300 hover:text-[#D4AF37] hover:border-[#D4AF37]/40 inline-flex items-center justify-center transition"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Corpo Rolável do Modal */}
            <div ref={modalBodyRef} className="p-6 overflow-y-auto space-y-3 flex-1">
              {toast && (
                <div
                  role="status"
                  className={`rounded-xl px-4 py-2.5 text-xs border flex items-center gap-2 ${
                    toast.type === 'success'
                      ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                      : 'bg-red-500/15 border-red-400/35 text-red-200'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{toast.text}</span>
                </div>
              )}

              {/* Formulário de Edição no Topo do Modal */}
              {editing && (
                <form
                  onSubmit={handleSaveEdit}
                  className="rounded-xl border border-[#D4AF37]/40 bg-[#1c191a] p-4 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#D4AF37]">
                      Editar Agendamento
                    </p>
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="text-[#D5D0CC] hover:text-[#FAF7F5]"
                      aria-label="Fechar edição"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-stone-400">Nome da cliente</span>
                      <input
                        type="text"
                        required
                        value={editing.nome}
                        onChange={(e) => setEditing({ ...editing, nome: e.target.value })}
                        placeholder="Nome da cliente"
                        className="w-full min-h-[42px] px-3 rounded-lg bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-xs text-[#FAF7F5]"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-stone-400">Telefone (WhatsApp)</span>
                      <input
                        type="text"
                        required
                        value={editing.telefone}
                        onChange={(e) => setEditing({ ...editing, telefone: e.target.value })}
                        placeholder="5555999999999"
                        className="w-full min-h-[42px] px-3 rounded-lg bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-xs text-[#FAF7F5]"
                      />
                    </label>
                    <label className="block space-y-1 sm:col-span-2">
                      <span className="text-[11px] text-stone-400">Serviço</span>
                      <select
                        value={editing.servico}
                        onChange={(e) => setEditing({ ...editing, servico: e.target.value })}
                        className="w-full min-h-[42px] px-3 rounded-lg bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-xs text-[#FAF7F5]"
                      >
                        {servicos.length > 0 ? (
                          servicos.map((sv) => (
                            <option key={sv.nome} value={sv.nome}>
                              {sv.nome} ({sv.duracaoMinutos}m)
                            </option>
                          ))
                        ) : (
                          <option value={editing.servico}>{editing.servico}</option>
                        )}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-stone-400">Data</span>
                      <input
                        type="date"
                        required
                        value={editing.data}
                        onChange={(e) => setEditing({ ...editing, data: e.target.value })}
                        className="w-full min-h-[42px] px-3 rounded-lg bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-xs text-[#FAF7F5]"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-stone-400">Horário</span>
                      <input
                        type="time"
                        required
                        step={300}
                        value={editing.horario}
                        onChange={(e) => setEditing({ ...editing, horario: e.target.value })}
                        className="w-full min-h-[42px] px-3 rounded-lg bg-[#141213] border border-[#272425] focus:border-[#D4AF37] outline-none text-xs text-[#FAF7F5]"
                      />
                    </label>
                  </div>

                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setEditing(null)}
                      className="min-h-[40px] px-3.5 rounded-lg border border-[#272425] text-xs text-[#D5D0CC]"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={busyId === editing.id}
                      className="min-h-[40px] px-4 rounded-lg bg-[#D4AF37] text-[#141213] text-xs font-semibold disabled:opacity-60"
                    >
                      {busyId === editing.id ? 'Salvando…' : 'Salvar Alterações'}
                    </button>
                  </div>
                </form>
              )}

              {/* Lista Horário a Horário */}
              {hourlySlots.map(({ time, agendamento, isContinuationAg, bloqueio, isContinuationBlock }) => {
                if (agendamento && isContinuationAg) {
                  return (
                    <div
                      key={`${time}-cont`}
                      className="rounded-xl border border-[#D4AF37]/15 bg-[#1c191a]/30 px-4 py-2 flex items-center justify-between gap-2"
                    >
                      <span className="font-serif text-sm text-[#D4AF37]/70">{time}</span>
                      <span className="text-xs text-stone-400 truncate">
                        Em atendimento ({agendamento.clienteNome} • até {hm(agendamento.fim)})
                      </span>
                    </div>
                  );
                }

                if (agendamento) {
                  const st = STATUS_STYLE[agendamento.status];
                  const waUrl = toWhatsAppUrl(agendamento.clienteTelefone);
                  const isConfirmingCancel = confirmCancelId === agendamento.id;

                  return (
                    <div
                      key={time}
                      className="rounded-xl border border-[#D4AF37]/30 bg-[#1c191a]/70 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="flex items-center gap-2 font-serif text-base text-[#D4AF37]">
                          <Clock className="w-3.5 h-3.5" />
                          {hm(agendamento.inicio)} – {hm(agendamento.fim)}
                        </p>
                        <span className={`text-[11px] px-2.5 py-0.5 rounded-full border ${st.cls}`}>
                          {st.label}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-1 text-xs">
                        <p className="text-[#FAF7F5] font-medium">{agendamento.clienteNome}</p>
                        <p className="text-[#D5D0CC]">{agendamento.clienteTelefone || 'Sem telefone'}</p>
                        <p className="text-[#C08478]">{agendamento.servico}</p>
                      </div>

                      {isConfirmingCancel ? (
                        <div className="rounded-lg border border-red-400/35 bg-red-500/10 p-3 flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs text-red-200">
                            Confirmar cancelamento de <strong>{agendamento.clienteNome}</strong> às{' '}
                            <strong>{hm(agendamento.inicio)}</strong>?
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setConfirmCancelId(null)}
                              className="min-h-[36px] px-3 rounded-lg border border-stone-700 text-xs text-stone-200 hover:bg-stone-800"
                            >
                              Voltar
                            </button>
                            <button
                              type="button"
                              disabled={busyId === agendamento.id}
                              onClick={() => handleConfirmCancel(agendamento)}
                              className="min-h-[36px] px-3 rounded-lg bg-red-500/90 hover:bg-red-500 text-white text-xs font-semibold disabled:opacity-60"
                            >
                              {busyId === agendamento.id ? 'Cancelando…' : 'Sim, Cancelar'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          {waUrl && (
                            <a
                              href={waUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold"
                            >
                              <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
                            </a>
                          )}
                          <button
                            type="button"
                            onClick={() => handleOpenEdit(agendamento)}
                            className="min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D4AF37]/35 text-xs text-[#D4AF37] hover:bg-[#D4AF37]/10"
                          >
                            <Edit3 className="w-3.5 h-3.5" /> Editar
                          </button>
                          <button
                            type="button"
                            disabled={busyId === agendamento.id}
                            onClick={() => {
                              setEditing(null);
                              setConfirmCancelId(agendamento.id);
                            }}
                            className="min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg border border-red-400/30 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> Cancelar
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }

                if (bloqueio && isContinuationBlock) {
                  return (
                    <div
                      key={`${time}-bl-cont`}
                      className="rounded-xl border border-stone-800/70 bg-[#1c191a]/30 px-4 py-2 flex items-center justify-between gap-2"
                    >
                      <span className="font-serif text-sm text-[#D4AF37]/70">{time}</span>
                      <span className="text-xs text-stone-400 truncate">
                        Bloqueio em andamento ({bloqueio.titulo})
                      </span>
                    </div>
                  );
                }

                if (bloqueio) {
                  return (
                    <div
                      key={time}
                      className="rounded-xl border border-[#272425] bg-[#1c191a]/70 px-4 py-3 flex items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="font-serif text-sm text-[#D4AF37] shrink-0">{time}</span>
                        <span className="text-xs text-[#D5D0CC] truncate">{bloqueio.titulo}</span>
                      </div>
                      <span className="shrink-0 text-[11px] px-2.5 py-0.5 rounded-full border border-[#D4AF37]/30 bg-[#141213] text-[#D4AF37]">
                        Bloqueio Manual
                      </span>
                    </div>
                  );
                }

                return (
                  <div
                    key={time}
                    className="rounded-xl border border-stone-800/70 bg-[#1c191a]/30 px-4 py-2.5 flex items-center justify-between"
                  >
                    <span className="font-serif text-sm text-[#D4AF37]/80">{time}</span>
                    <span className="text-[11px] text-emerald-300/75">
                      {selectedDayOpen ? 'Livre' : 'Bloqueado (Fim de semana)'}
                    </span>
                  </div>
                );
              })}

              {/* Cancelados do dia (histórico discreto) */}
              {selectedDayEntries.cancelled.length > 0 && (
                <div className="pt-3 border-t border-stone-800/80 space-y-1.5">
                  <p className="text-[11px] uppercase tracking-wider text-red-300/70">
                    Cancelados neste dia ({selectedDayEntries.cancelled.length})
                  </p>
                  {selectedDayEntries.cancelled.map((ag) => (
                    <div key={ag.id} className="text-xs text-[#D5D0CC]/60 flex items-center justify-between">
                      <span>
                        {hm(ag.inicio)} • {ag.clienteNome} — {ag.servico}
                      </span>
                      <span className="text-red-300/70">Cancelado</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
