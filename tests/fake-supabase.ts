/** Banco em memória com a parte da API do supabase-js usada pelo projeto. */
type Row = Record<string, unknown>;
type Predicate = (row: Row) => boolean;

const PRIMARY_KEY: Record<string, string> = { chat_sessions: 'telefone', clientes: 'telefone' };
const DEFAULTS: Record<string, Row> = {
  agendamentos: {
    status: 'confirmado',
    google_event_id: null,
    observacoes: null,
    lembrete_24h_enviado: false,
    lembrete_2h_enviado: false,
    avaliacao_enviada: false,
    convite_manutencao_enviado: false,
  },
  chat_sessions: { ia_pausada_ate: null, historico_mensagens: [], contexto_atual: {} },
};

function read(row: Row, column: string): unknown {
  const [field, key] = column.split('->>');
  return key ? (row[field] as Row | null)?.[key] : row[field];
}

function compare(a: unknown, b: unknown): number {
  const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v);
  if (isDate(a) && isDate(b)) return new Date(a as string).getTime() - new Date(b as string).getTime();
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

export class FakeDb {
  tables: Record<string, Row[]> = { clientes: [], servicos: [], agendamentos: [], chat_sessions: [], configuracoes_estudio: [] };
  /** Permite simular falha: devolve uma mensagem de erro para a operação. */
  failOn: (table: string, operation: string) => string | null = () => null;
  private seq = 0;

  insert(table: string, row: Row): Row {
    const created = { ...DEFAULTS[table], id: `${table}-${++this.seq}`, created_at: new Date().toISOString(), ...row };
    this.tables[table].push(created);
    return created;
  }

  from(table: string) {
    return new Query(this, table);
  }
}

interface Result {
  data: unknown;
  error: { message: string; code?: string } | null;
}

class Query implements PromiseLike<Result> {
  private operation: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  private payload: Row = {};
  private ignoreDuplicates = false;
  private filters: Predicate[] = [];
  private mode: 'many' | 'one' = 'many';
  private max = Infinity;

  constructor(private db: FakeDb, private table: string) {}

  select() { return this; }
  insert(row: Row) { this.operation = 'insert'; this.payload = row; return this; }
  update(row: Row) { this.operation = 'update'; this.payload = row; return this; }
  upsert(row: Row, options?: { ignoreDuplicates?: boolean }) {
    this.operation = 'upsert'; this.payload = row; this.ignoreDuplicates = Boolean(options?.ignoreDuplicates); return this;
  }
  delete() { this.operation = 'delete'; return this; }
  private where(p: Predicate) { this.filters.push(p); return this; }
  eq(c: string, v: unknown) { return this.where((r) => read(r, c) === v); }
  neq(c: string, v: unknown) { return this.where((r) => read(r, c) !== v); }
  in(c: string, v: unknown[]) { return this.where((r) => v.includes(read(r, c))); }
  lt(c: string, v: unknown) { return this.where((r) => read(r, c) != null && compare(read(r, c), v) < 0); }
  lte(c: string, v: unknown) { return this.where((r) => read(r, c) != null && compare(read(r, c), v) <= 0); }
  gt(c: string, v: unknown) { return this.where((r) => read(r, c) != null && compare(read(r, c), v) > 0); }
  gte(c: string, v: unknown) { return this.where((r) => read(r, c) != null && compare(read(r, c), v) >= 0); }
  like(c: string, v: string) { return this.where((r) => String(read(r, c)).startsWith(v.replace('%', ''))); }
  or(expression: string) {
    const options = expression.split(',').map((part) => part.split('.eq.'));
    return this.where((r) => options.some(([c, v]) => read(r, c) === v));
  }
  order() { return this; }
  limit(n: number) { this.max = n; return this; }
  maybeSingle() { this.mode = 'one'; return this; }
  single() { this.mode = 'one'; return this; }

  private withRelations(row: Row): Row {
    if (this.table !== 'agendamentos') return { ...row };
    const find = (t: string, id: unknown) => this.db.tables[t].find((r) => r.id === id) ?? null;
    return { ...row, clientes: find('clientes', row.cliente_id), servicos: find('servicos', row.servico_id) };
  }

  private run(): Result {
    const failure = this.db.failOn(this.table, this.operation);
    if (failure) return { data: null, error: { message: failure } };
    const rows = this.db.tables[this.table];
    if (!rows) return { data: null, error: { code: '42P01', message: `relation "${this.table}" does not exist` } };
    const matches = rows.filter((r) => this.filters.every((f) => f(r)));
    let result: Row[] = matches;

    if (this.operation === 'insert') {
      result = [this.db.insert(this.table, this.payload)];
    } else if (this.operation === 'update') {
      matches.forEach((r) => Object.assign(r, this.payload));
    } else if (this.operation === 'delete') {
      this.db.tables[this.table] = rows.filter((r) => !matches.includes(r));
    } else if (this.operation === 'upsert') {
      const pk = PRIMARY_KEY[this.table] ?? 'id';
      const existing = rows.find((r) => r[pk] === this.payload[pk]);
      if (existing && this.ignoreDuplicates) result = [];
      else if (existing) { Object.assign(existing, this.payload); result = [existing]; }
      else result = [this.db.insert(this.table, this.payload)];
    }
    const data = structuredClone(result.slice(0, this.max).map((r) => this.withRelations(r)));
    return { data: this.mode === 'one' ? data[0] ?? null : data, error: null };
  }

  then<A = Result, B = never>(
    resolve?: ((value: Result) => A | PromiseLike<A>) | null,
    reject?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return new Promise<Result>((done) => setTimeout(() => done(this.run()), 1)).then(resolve, reject);
  }
}
