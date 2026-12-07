-- ==============================================================================
-- MIGRATION 003: Configurações operacionais do estúdio (Sábados, Domingos e Horários)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.configuracoes_estudio (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    liberar_sabado BOOLEAN NOT NULL DEFAULT false,
    liberar_domingo BOOLEAN NOT NULL DEFAULT false,
    horario_inicio VARCHAR(5) NOT NULL DEFAULT '08:30',
    horario_fim VARCHAR(5) NOT NULL DEFAULT '19:00',
    intervalo_minutos INTEGER NOT NULL DEFAULT 30 CHECK (intervalo_minutos BETWEEN 10 AND 120),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

INSERT INTO public.configuracoes_estudio (
    id,
    liberar_sabado,
    liberar_domingo,
    horario_inicio,
    horario_fim,
    intervalo_minutos
)
VALUES (1, false, false, '08:30', '19:00', 30)
ON CONFLICT (id) DO NOTHING;

DROP TRIGGER IF EXISTS trg_configuracoes_estudio_updated_at ON public.configuracoes_estudio;
CREATE TRIGGER trg_configuracoes_estudio_updated_at
    BEFORE UPDATE ON public.configuracoes_estudio
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

ALTER TABLE public.configuracoes_estudio ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service Role acesso irrestrito configuracoes_estudio" ON public.configuracoes_estudio;
CREATE POLICY "Service Role acesso irrestrito configuracoes_estudio"
    ON public.configuracoes_estudio
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Leitura autenticada configuracoes_estudio" ON public.configuracoes_estudio;
CREATE POLICY "Leitura autenticada configuracoes_estudio"
    ON public.configuracoes_estudio
    FOR SELECT
    TO authenticated
    USING (true);
