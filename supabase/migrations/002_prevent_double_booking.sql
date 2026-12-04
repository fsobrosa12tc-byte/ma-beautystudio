-- ==============================================================================
-- MIGRATION 002: impede dois agendamentos CONFIRMADOS sobrepostos (agenda de 1 profissional)
-- ATENÇÃO: se já existirem agendamentos confirmados sobrepostos, esta migration falha.
-- Nesse caso, corrija/cancele os duplicados antes de rodar.
-- ==============================================================================
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE public.agendamentos
    DROP CONSTRAINT IF EXISTS agendamentos_sem_sobreposicao;

ALTER TABLE public.agendamentos
    ADD CONSTRAINT agendamentos_sem_sobreposicao
    EXCLUDE USING gist (
        tstzrange(data_hora_inicio, data_hora_fim, '[)') WITH &&
    )
    WHERE (status = 'confirmado');
