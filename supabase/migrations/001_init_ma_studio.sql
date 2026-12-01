-- ==============================================================================
-- SCHEMA OFICIAL: MA STUDIO BEAUTY (MARKS AI)
-- MIGRATION: 001_init_ma_studio.sql
-- DIRETRIZES: Idempotência, RLS Ativado e Tipagem Estrita
-- ==============================================================================

-- 1. Habilitar extensões necessárias
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 2. Tabela: clientes
CREATE TABLE IF NOT EXISTS public.clientes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    telefone VARCHAR(32) NOT NULL UNIQUE,
    nome VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_clientes_telefone ON public.clientes (telefone);

-- 3. Tabela: servicos
CREATE TABLE IF NOT EXISTS public.servicos (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    nome VARCHAR(255) NOT NULL UNIQUE,
    slug VARCHAR(120) NOT NULL UNIQUE,
    duracao_minutos INTEGER NOT NULL,
    elegivel_manutencao BOOLEAN NOT NULL DEFAULT false,
    preco_base NUMERIC(10, 2) DEFAULT NULL,
    descricao TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_servicos_slug ON public.servicos (slug);

-- 4. Inserção Idempotente dos 6 Serviços Oficiais MA Studio Beauty
INSERT INTO public.servicos (nome, slug, duracao_minutos, elegivel_manutencao, descricao)
VALUES 
    ('Esmaltação Tradicional / Gel', 'esmaltacao-gel', 60, false, 'Acabamento sofisticado com durabilidade prolongada, brilho espelhado e secagem imediata em cabine LED/UV.'),
    ('Blindagem', 'blindagem', 75, false, 'Camada de proteção e nivelamento para unhas naturais, prevenindo quebras e aumentando a fixação do esmalte.'),
    ('Banho de Gel', 'banho-de-gel', 90, true, 'Estruturação em gel sobre a extensão natural das unhas, oferecendo resistência superior e brilho impecável.'),
    ('Alongamento Molde F1 e Soft Gel', 'alongamento-f1-softgel', 120, true, 'Extensão de alta precisão e naturalidade milimétrica, proporcionando formato elegante, leveza e alta durabilidade.'),
    ('Manutenção Especializada', 'manutencao-especializada', 90, true, 'Reposição estrutural, nivelamento e renovação do brilho para alongamentos em Gel, Molde F1 e Soft Gel.'),
    ('Plástica e Spa dos Pés', 'spa-dos-pes', 75, false, 'Tratamento regenerativo e esfoliação profunda com hidratação nutritiva e acabamento estético impecável.')
ON CONFLICT (slug) DO UPDATE 
SET 
    duracao_minutos = EXCLUDED.duracao_minutos,
    elegivel_manutencao = EXCLUDED.elegivel_manutencao,
    descricao = EXCLUDED.descricao;

-- 5. Tabela: agendamentos
CREATE TABLE IF NOT EXISTS public.agendamentos (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    cliente_id UUID NOT NULL REFERENCES public.clientes(id) ON DELETE CASCADE,
    servico_id UUID NOT NULL REFERENCES public.servicos(id) ON DELETE RESTRICT,
    google_event_id VARCHAR(255) UNIQUE,
    data_hora_inicio TIMESTAMPTZ NOT NULL,
    data_hora_fim TIMESTAMPTZ NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'confirmado' CHECK (status IN ('confirmado', 'cancelado', 'concluido')),
    lembrete_24h_enviado BOOLEAN NOT NULL DEFAULT false,
    lembrete_2h_enviado BOOLEAN NOT NULL DEFAULT false,
    avaliacao_enviada BOOLEAN NOT NULL DEFAULT false,
    convite_manutencao_enviado BOOLEAN NOT NULL DEFAULT false,
    observacoes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_agendamentos_datas ON public.agendamentos (data_hora_inicio, data_hora_fim);
CREATE INDEX IF NOT EXISTS idx_agendamentos_cliente ON public.agendamentos (cliente_id);
CREATE INDEX IF NOT EXISTS idx_agendamentos_status ON public.agendamentos (status);

-- 6. Tabela: chat_sessions (Gerenciamento de Human Handoff e Histórico de Conversa)
CREATE TABLE IF NOT EXISTS public.chat_sessions (
    telefone VARCHAR(32) PRIMARY KEY,
    ia_pausada_ate TIMESTAMPTZ DEFAULT NULL,
    historico_mensagens JSONB NOT NULL DEFAULT '[]'::jsonb,
    contexto_atual JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_pausada ON public.chat_sessions (ia_pausada_ate);

-- 7. Função e Triggers para atualização automática de updated_at
CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_agendamentos_updated_at ON public.agendamentos;
CREATE TRIGGER trg_agendamentos_updated_at
    BEFORE UPDATE ON public.agendamentos
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

DROP TRIGGER IF EXISTS trg_chat_sessions_updated_at ON public.chat_sessions;
CREATE TRIGGER trg_chat_sessions_updated_at
    BEFORE UPDATE ON public.chat_sessions
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

-- 8. Configuração de Row Level Security (RLS)
-- Todas as tabelas têm RLS ativado. O acesso pela aplicação é feito via SUPABASE_SERVICE_ROLE_KEY
ALTER TABLE public.clientes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.servicos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agendamentos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;

-- Políticas de RLS para Service Role (Bypass completo via server-side seguro)
CREATE POLICY "Service Role acesso irrestrito a clientes"
    ON public.clientes
    TO service_role
    USING (true)
    WITH CHECK (true);

CREATE POLICY "Service Role acesso irrestrito a servicos"
    ON public.servicos
    TO service_role
    USING (true)
    WITH CHECK (true);

-- Leitura pública para lista de serviços (usado para catálogo)
CREATE POLICY "Leitura pública de serviços ativos"
    ON public.servicos
    FOR SELECT
    TO anon, authenticated
    USING (true);

CREATE POLICY "Service Role acesso irrestrito a agendamentos"
    ON public.agendamentos
    TO service_role
    USING (true)
    WITH CHECK (true);

CREATE POLICY "Service Role acesso irrestrito a chat_sessions"
    ON public.chat_sessions
    TO service_role
    USING (true)
    WITH CHECK (true);
