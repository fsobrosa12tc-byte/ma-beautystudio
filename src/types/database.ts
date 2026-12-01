export interface Cliente {
  id: string;
  telefone: string;
  nome: string;
  created_at: string;
}

export interface Servico {
  id: string;
  nome: string;
  slug: string;
  duracao_minutos: number;
  elegivel_manutencao: boolean;
  preco_base?: number | null;
  descricao?: string | null;
  created_at: string;
}

export type StatusAgendamento = 'confirmado' | 'cancelado' | 'concluido';

export interface Agendamento {
  id: string;
  cliente_id: string;
  servico_id: string;
  google_event_id: string | null;
  data_hora_inicio: string; // ISO string timestamptz
  data_hora_fim: string;   // ISO string timestamptz
  status: StatusAgendamento;
  lembrete_24h_enviado: boolean;
  lembrete_2h_enviado: boolean;
  avaliacao_enviada: boolean;
  convite_manutencao_enviado: boolean;
  observacoes?: string | null;
  created_at: string;
  updated_at: string;
  // Joins
  cliente?: Cliente;
  servico?: Servico;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  timestamp: string;
}

export interface ChatSession {
  telefone: string;
  ia_pausada_ate: string | null; // ISO timestamptz
  historico_mensagens: ChatMessage[];
  contexto_atual: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}
