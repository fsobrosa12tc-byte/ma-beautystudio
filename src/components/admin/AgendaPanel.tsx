'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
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

export const AgendaPanel: React.FC = () => {
  const todayIso = useMemo(() => todayYmdInStudio(), []);
  const [month, setMonth] = useState<string>(() => todayIso.slice(0, 7));
  const [selectedDay, setSelectedDay] = useState<string>(() => todayIso);
  const [config, setConfig] = useState<StudioConfigState>(DEFAULT_CONFIG);
  const [servicos, setServicos] = useState<ServiceOption[]>([]);
  const [items, setItems] = useState<Agendamento[]>([]);
  const [blocks, setBlocks] = useState<Bloqueio[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [savingConfig, setSavingConfig] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    id: string;
    nome: string;
    telefone: string;
    servico: string;
  } | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const monthRef = useRef(month);
  monthRef.current = month;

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
    } catch (e: unknown) {
      setConfig((prev) => ({ ...prev, [field]: !nextValue }));
      setError(e instanceof Error ? e.message : 'Falha ao atualizar funcionamento');
    } finally {
      setSavingConfig(null);
    }
  };

  const handleCancelAppointment = async (ag: Agendamento) => {
    if (!window.confirm(`Cancelar o horário de ${ag.clienteNome} (${ag.servico} às ${hm(ag.inicio)})?`)) return;
    setBusyId(ag.id);
    try {
      const res = await fetch('/api/admin/agenda', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel_appointment', agendamentoId: ag.id }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao cancelar');
      await load(month, true);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Falha ao cancelar agendamento');
    } finally {
      setBusyId(null);
    }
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
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao editar agendamento');
      setEditing(null);
      await load(month, true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Falha ao salvar edição');
    } finally {
      setBusyId(null);
    }
  };

  const handleMonthChange = (delta: number) => {
    const nextMonth = shiftMonth(month, delta);
    setMonth(nextMonth);
    setSelectedDay(nextMonth === todayIso.slice(0, 7) ? todayIso : `${nextMonth}-01`);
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

  // Agrupa agendamentos ativos e bloqueios por dia (YYYY-MM-DD)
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
      const ymd = new Date(ag.inicio).toLocaleDateString('en-CA', { timeZone: TZ });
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

  // Detalhamento horário a horário do dia selecionado
  const selectedDayWeekday = useMemo(() => {
    const [y, m, d] = selectedDay.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  }, [selectedDay]);

  const selectedDayOpen =
    selectedDayWeekday === 6
      ? config.liberarSabado
      : selectedDayWeekday === 0
      ? config.liberarDomingo
      : true;

  const selectedDayEntries = dayDataMap[selectedDay] || { active: [], cancelled: [], blocks: [] };

  const hourlySlots = useMemo(() => {
    const startMin = parseMinutes(config.horarioInicio);
    const endMin = parseMinutes(config.horarioFim);
    const step = config.intervaloMinutos || 30;
    const slots: Array<{
      time: string;
      agendamento?: Agendamento;
      bloqueio?: Bloqueio;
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

      const blMatch = !agMatch
        ? selectedDayEntries.blocks.find((bl) => {
            const s = new Date(bl.inicio).getTime();
            const e = new Date(bl.fim).getTime();
            return s < slotEndMs && e > slotStartMs;
          })
        : undefined;

      slots.push({ time: timeStr, agendamento: agMatch, bloqueio: blMatch });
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

      {/* Barra de Navegação do Mês */}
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

        {loading && (
          <div className="flex items-center gap-2 text-sm text-[#D5D0CC] py-6">
            <Loader2 className="w-4 h-4 animate-spin" /> Carregando calendário…
          </div>
        )}

        {error && <p className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2">{error}</p>}

        {/* Grade de Calendário Mensal (7 colunas: Dom a Sáb) */}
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
                    onClick={() => setSelectedDay(cell.ymd!)}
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

      {/* Detalhamento Horário a Horário do Dia Selecionado */}
      <div className="rounded-2xl border border-[#D4AF37]/25 bg-[#1c191a]/80 p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#272425] pb-3">
          <div>
            <p className="text-[11px] uppercase tracking-widest text-[#C08478]">Detalhamento do Dia</p>
            <h3 className="font-serif text-lg text-[#FAF7F5] capitalize">{dayLabelPt(selectedDay)}</h3>
          </div>
          <span
            className={`text-xs px-3 py-1 rounded-full border ${
              selectedDayOpen
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                : 'bg-stone-500/15 text-stone-300 border-stone-500/30'
            }`}
          >
            {selectedDayOpen ? `Aberto • ${config.horarioInicio} às ${config.horarioFim}` : 'Bloqueado (Fim de semana)'}
          </span>
        </div>

        {/* Formulário inline de edição (Nome, Telefone, Serviço) */}
        {editing && (
          <form onSubmit={handleSaveEdit} className="rounded-xl border border-[#D4AF37]/40 bg-[#141213] p-4 space-y-3">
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
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                type="text"
                required
                value={editing.nome}
                onChange={(e) => setEditing({ ...editing, nome: e.target.value })}
                placeholder="Nome da cliente"
                className="min-h-[42px] px-3 rounded-lg bg-[#1c191a] border border-[#272425] text-xs text-[#FAF7F5]"
              />
              <input
                type="text"
                required
                value={editing.telefone}
                onChange={(e) => setEditing({ ...editing, telefone: e.target.value })}
                placeholder="Telefone WhatsApp"
                className="min-h-[42px] px-3 rounded-lg bg-[#1c191a] border border-[#272425] text-xs text-[#FAF7F5]"
              />
              <select
                value={editing.servico}
                onChange={(e) => setEditing({ ...editing, servico: e.target.value })}
                className="min-h-[42px] px-3 rounded-lg bg-[#1c191a] border border-[#272425] text-xs text-[#FAF7F5]"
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
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="min-h-[40px] px-3 rounded-lg border border-[#272425] text-xs text-[#D5D0CC]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={busyId === editing.id}
                className="min-h-[40px] px-4 rounded-lg bg-[#D4AF37] text-[#141213] text-xs font-semibold"
              >
                {busyId === editing.id ? 'Salvando…' : 'Salvar Alterações'}
              </button>
            </div>
          </form>
        )}

        {/* Grade Horário a Horário */}
        <div className="space-y-2">
          {hourlySlots.map(({ time, agendamento, bloqueio }) => {
            if (agendamento) {
              const st = STATUS_STYLE[agendamento.status];
              return (
                <div
                  key={time}
                  className="rounded-xl border border-[#D4AF37]/30 bg-[#141213] p-3.5 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="flex items-center gap-2 font-serif text-base text-[#D4AF37]">
                      <Clock className="w-3.5 h-3.5" />
                      {time} <span className="text-xs text-[#D5D0CC]/60 font-sans">({hm(agendamento.inicio)} – {hm(agendamento.fim)})</span>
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

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {agendamento.clienteTelefone && (
                      <a
                        href={`https://wa.me/${agendamento.clienteTelefone}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold"
                      >
                        <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setEditing({
                          id: agendamento.id,
                          nome: agendamento.clienteNome,
                          telefone: agendamento.clienteTelefone,
                          servico: agendamento.servico,
                        })
                      }
                      className="min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D4AF37]/35 text-xs text-[#D4AF37] hover:bg-[#D4AF37]/10"
                    >
                      <Edit3 className="w-3.5 h-3.5" /> Editar
                    </button>
                    <button
                      type="button"
                      disabled={busyId === agendamento.id}
                      onClick={() => handleCancelAppointment(agendamento)}
                      className="min-h-[38px] px-3 inline-flex items-center gap-1.5 rounded-lg border border-red-400/30 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Cancelar
                    </button>
                  </div>
                </div>
              );
            }

            if (bloqueio) {
              return (
                <div
                  key={time}
                  className="rounded-xl border border-[#272425] bg-[#141213]/80 px-3.5 py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="font-serif text-sm text-[#D4AF37] shrink-0">{time}</span>
                    <span className="text-xs text-[#D5D0CC] truncate">{bloqueio.titulo}</span>
                  </div>
                  <span className="shrink-0 text-[11px] px-2.5 py-0.5 rounded-full border border-[#D4AF37]/30 bg-[#1c191a] text-[#D4AF37]">
                    Bloqueio Manual
                  </span>
                </div>
              );
            }

            return (
              <div
                key={time}
                className="rounded-xl border border-[#272425]/60 bg-[#141213]/40 px-3.5 py-2 flex items-center justify-between"
              >
                <span className="font-serif text-sm text-[#D4AF37]/80">{time}</span>
                <span className="text-[11px] text-emerald-300/75">
                  {selectedDayOpen ? 'Livre' : 'Bloqueado (Fim de semana)'}
                </span>
              </div>
            );
          })}
        </div>

        {/* Cancelados do dia (histórico discreto) */}
        {selectedDayEntries.cancelled.length > 0 && (
          <div className="pt-2 border-t border-[#272425] space-y-1.5">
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
    </section>
  );
};
