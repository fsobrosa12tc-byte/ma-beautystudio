'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CalendarDays, Clock, Loader2, Lock, MessageCircle } from 'lucide-react';

type Range = 'hoje' | 'amanha' | '7dias';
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

const TZ = 'America/Sao_Paulo';

const TABS: { id: Range; label: string }[] = [
  { id: 'hoje', label: 'Hoje' },
  { id: 'amanha', label: 'Amanhã' },
  { id: '7dias', label: 'Próximos 7 Dias' },
];

const STATUS_STYLE: Record<Status, { label: string; cls: string }> = {
  confirmado: { label: 'Confirmado', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30' },
  cancelado: { label: 'Cancelado', cls: 'bg-red-500/15 text-red-300 border-red-400/30' },
  concluido: { label: 'Concluído', cls: 'bg-sky-500/15 text-sky-300 border-sky-400/30' },
};

const hm = (iso: string) =>
  new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: TZ });

const dayLabel = (iso: string) =>
  new Date(iso).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit', timeZone: TZ });

const dayKey = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });

export const AgendaPanel: React.FC = () => {
  const [range, setRange] = useState<Range>('hoje');
  const [items, setItems] = useState<Agendamento[]>([]);
  const [blocks, setBlocks] = useState<Bloqueio[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (r: Range) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/agenda?range=${r}`, { cache: 'no-store' });
      if (res.status === 401 || res.status === 403) {
        window.location.href = '/admin/login?error=403';
        return;
      }
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Falha ao carregar a agenda');
      setItems(json.agendamentos || []);
      setBlocks(json.bloqueios || []);
    } catch (e: any) {
      setError(e?.message || 'Falha ao carregar a agenda');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(range);
  }, [range, load]);

  // Agrupa agendamentos e bloqueios por dia, ordenados por horário
  type Entry =
    | { kind: 'ag'; at: string; data: Agendamento }
    | { kind: 'bl'; at: string; data: Bloqueio };

  const entries: Entry[] = [
    ...items.map((data) => ({ kind: 'ag' as const, at: data.inicio, data })),
    ...blocks.map((data) => ({ kind: 'bl' as const, at: data.inicio, data })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  const groups = entries.reduce<Record<string, Entry[]>>((acc, e) => {
    (acc[dayKey(e.at)] ||= []).push(e);
    return acc;
  }, {});

  return (
    <section aria-labelledby="agenda-title">
      <h2 id="agenda-title" className="font-serif text-lg text-[#FAF7F5] mb-3 flex items-center gap-2">
        <CalendarDays className="w-4 h-4 text-[#D4AF37]" /> Agenda de Atendimentos
      </h2>

      <div role="tablist" className="grid grid-cols-3 gap-2 mb-4">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={range === t.id}
            onClick={() => setRange(t.id)}
            className={`min-h-[44px] rounded-xl text-xs font-medium border transition ${
              range === t.id
                ? 'bg-[#D4AF37] text-[#141213] border-[#D4AF37]'
                : 'bg-[#1c191a] text-[#D5D0CC] border-[#272425] hover:border-[#D4AF37]/40'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-sm text-[#D5D0CC] py-6">
          <Loader2 className="w-4 h-4 animate-spin" /> Carregando agenda…
        </div>
      )}

      {!loading && error && <p className="text-sm text-red-300 py-4">{error}</p>}

      {!loading && !error && entries.length === 0 && (
        <div className="rounded-2xl border border-dashed border-[#D4AF37]/25 py-10 text-center text-sm text-[#D5D0CC]">
          Nenhum agendamento para esta data
        </div>
      )}

      {!loading && !error && entries.length > 0 && (
        <div className="space-y-6">
          {Object.entries(groups).map(([key, list]) => (
            <div key={key} className="space-y-3">
              {range === '7dias' && (
                <h3 className="text-xs uppercase tracking-widest text-[#C08478] capitalize">{dayLabel(list[0].at)}</h3>
              )}
              {list.map((e) =>
                e.kind === 'bl' ? (
                  <div
                    key={`b-${e.data.id}`}
                    className="rounded-2xl border border-[#272425] bg-[#141213] p-4 flex items-center gap-3 text-sm text-[#D5D0CC]"
                  >
                    <Lock className="w-4 h-4 text-[#D4AF37]/70 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-[#D4AF37] font-medium">
                        {hm(e.data.inicio)} - {hm(e.data.fim)}
                      </p>
                      <p className="text-xs truncate">Bloqueio na agenda: {e.data.titulo}</p>
                    </div>
                  </div>
                ) : (
                  <article
                    key={e.data.id}
                    className="rounded-2xl border border-[#D4AF37]/20 bg-[#1c191a]/80 p-4 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <p className="flex items-center gap-2 text-lg font-serif text-[#D4AF37]">
                        <Clock className="w-4 h-4" />
                        {hm(e.data.inicio)} - {hm(e.data.fim)}
                      </p>
                      <span
                        className={`text-[11px] px-2.5 py-1 rounded-full border ${STATUS_STYLE[e.data.status].cls}`}
                      >
                        {STATUS_STYLE[e.data.status].label}
                      </span>
                    </div>

                    <div>
                      <p className="text-sm font-medium text-[#FAF7F5]">{e.data.clienteNome}</p>
                      <p className="text-xs text-[#D5D0CC]">{e.data.servico}</p>
                      {e.data.observacoes && (
                        <p className="text-[11px] text-[#D5D0CC]/70 mt-1">Obs: {e.data.observacoes}</p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 text-[11px] text-[#D5D0CC]/80">
                      <span className={e.data.lembrete24h ? 'text-emerald-300' : ''}>
                        Lembrete 24h: {e.data.lembrete24h ? 'enviado ✓' : 'pendente'}
                      </span>
                      <span>•</span>
                      <span className={e.data.lembrete2h ? 'text-emerald-300' : ''}>
                        2h: {e.data.lembrete2h ? 'enviado ✓' : 'pendente'}
                      </span>
                    </div>

                    {e.data.clienteTelefone && (
                      <a
                        href={`https://wa.me/${e.data.clienteTelefone}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="w-full min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#C08478] text-[#141213] text-xs font-semibold uppercase tracking-wider"
                      >
                        <MessageCircle className="w-4 h-4" /> Chamar no WhatsApp
                      </a>
                    )}
                  </article>
                )
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
