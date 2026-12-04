-- ==============================================================================
-- MIGRATION 003: Fila Global Sequencial, Cooldown (10s) e Deduplicação da Dorothy
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.dorothy_queue_state (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    locked_by TEXT DEFAULT NULL,
    locked_until TIMESTAMPTZ DEFAULT NULL,
    last_finished_at TIMESTAMPTZ DEFAULT NULL,
    last_phone VARCHAR(32) DEFAULT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

INSERT INTO public.dorothy_queue_state (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.dorothy_queue_tickets (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    telefone VARCHAR(32) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'processing', 'done', 'expired')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dorothy_tickets_active
    ON public.dorothy_queue_tickets (status, id)
    WHERE status IN ('waiting', 'processing');

CREATE TABLE IF NOT EXISTS public.dorothy_processed_messages (
    message_id VARCHAR(255) PRIMARY KEY,
    telefone VARCHAR(32) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.dorothy_queue_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dorothy_queue_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dorothy_processed_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service Role acesso irrestrito dorothy_queue_state" ON public.dorothy_queue_state;
CREATE POLICY "Service Role acesso irrestrito dorothy_queue_state"
    ON public.dorothy_queue_state
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Service Role acesso irrestrito dorothy_queue_tickets" ON public.dorothy_queue_tickets;
CREATE POLICY "Service Role acesso irrestrito dorothy_queue_tickets"
    ON public.dorothy_queue_tickets
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Service Role acesso irrestrito dorothy_processed_messages" ON public.dorothy_processed_messages;
CREATE POLICY "Service Role acesso irrestrito dorothy_processed_messages"
    ON public.dorothy_processed_messages
    TO service_role
    USING (true)
    WITH CHECK (true);

-- Enfileira uma nova solicitação em ordem FIFO estrita
CREATE OR REPLACE FUNCTION public.enqueue_dorothy_turn(
    p_telefone TEXT,
    p_ttl_seconds INTEGER DEFAULT 90
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_ticket_id BIGINT;
BEGIN
    UPDATE public.dorothy_queue_tickets
    SET status = 'expired'
    WHERE status IN ('waiting', 'processing')
      AND expires_at < timezone('utc'::text, now());

    INSERT INTO public.dorothy_queue_tickets (telefone, status, expires_at)
    VALUES (
        p_telefone,
        'waiting',
        timezone('utc'::text, now()) + make_interval(secs => GREATEST(15, p_ttl_seconds))
    )
    RETURNING id INTO v_ticket_id;

    RETURN v_ticket_id;
END;
$$;

-- Tenta adquirir o turno exclusivo da fila respeitando:
-- 1) Ordem FIFO (nenhum ticket anterior ativo)
-- 2) Nenhum outro atendimento em andamento (locked_by/locked_until)
-- 3) Cooldown mínimo obrigatório (p_cooldown_seconds) desde o fim da última resposta
CREATE OR REPLACE FUNCTION public.try_acquire_dorothy_turn(
    p_ticket_id BIGINT,
    p_worker_id TEXT,
    p_cooldown_seconds INTEGER DEFAULT 10,
    p_lease_seconds INTEGER DEFAULT 55
)
RETURNS TABLE(acquired BOOLEAN, wait_ms INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_state public.dorothy_queue_state%ROWTYPE;
    v_has_ahead BOOLEAN;
    v_cooldown_until TIMESTAMPTZ;
    v_remaining_ms INTEGER;
BEGIN
    SELECT * INTO v_state
    FROM public.dorothy_queue_state
    WHERE id = 1
    FOR UPDATE;

    UPDATE public.dorothy_queue_tickets
    SET status = 'expired'
    WHERE status IN ('waiting', 'processing')
      AND expires_at < v_now;

    SELECT EXISTS (
        SELECT 1
        FROM public.dorothy_queue_tickets t
        WHERE t.id < p_ticket_id
          AND t.status IN ('waiting', 'processing')
          AND t.expires_at >= v_now
    ) INTO v_has_ahead;

    IF v_has_ahead THEN
        RETURN QUERY SELECT false, 1000;
        RETURN;
    END IF;

    IF v_state.locked_by IS NOT NULL AND v_state.locked_until IS NOT NULL AND v_state.locked_until > v_now THEN
        RETURN QUERY SELECT false, 1000;
        RETURN;
    END IF;

    IF v_state.last_finished_at IS NOT NULL THEN
        v_cooldown_until := v_state.last_finished_at + make_interval(secs => GREATEST(0, p_cooldown_seconds));
        IF v_cooldown_until > v_now THEN
            v_remaining_ms := GREATEST(250, CEIL(EXTRACT(EPOCH FROM (v_cooldown_until - v_now)) * 1000)::INTEGER);
            RETURN QUERY SELECT false, v_remaining_ms;
            RETURN;
        END IF;
    END IF;

    UPDATE public.dorothy_queue_state
    SET locked_by = p_worker_id,
        locked_until = v_now + make_interval(secs => GREATEST(10, p_lease_seconds)),
        updated_at = v_now
    WHERE id = 1;

    UPDATE public.dorothy_queue_tickets
    SET status = 'processing'
    WHERE id = p_ticket_id;

    RETURN QUERY SELECT true, 0;
END;
$$;

-- Libera o turno ao final do envio da resposta e inicia a janela de cooldown de 10s
CREATE OR REPLACE FUNCTION public.release_dorothy_turn(
    p_ticket_id BIGINT,
    p_worker_id TEXT,
    p_telefone TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
    UPDATE public.dorothy_queue_state
    SET locked_by = NULL,
        locked_until = NULL,
        last_finished_at = v_now,
        last_phone = p_telefone,
        updated_at = v_now
    WHERE id = 1
      AND locked_by = p_worker_id;

    UPDATE public.dorothy_queue_tickets
    SET status = 'done'
    WHERE id = p_ticket_id;
END;
$$;
