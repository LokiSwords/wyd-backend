-- Schema completo — idempotente, seguro para rodar em banco novo ou existente

-- ── licenses ─────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS licenses (
  id                    uuid      PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  token                 text      NOT NULL,
  expires_at            timestamp,
  duration_days         integer   NOT NULL DEFAULT 30,
  max_instances         integer   NOT NULL DEFAULT 1,
  owner_email           text,
  password_hash         text,
  is_sys_admin          boolean   NOT NULL DEFAULT false,
  active                boolean   NOT NULL DEFAULT true,
  failed_login_attempts integer   NOT NULL DEFAULT 0,
  locked_until          timestamp,
  created_at            timestamp NOT NULL DEFAULT now()
);

ALTER TABLE licenses ADD COLUMN IF NOT EXISTS duration_days         integer   NOT NULL DEFAULT 30;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS max_instances         integer   NOT NULL DEFAULT 1;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS owner_email           text;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS password_hash         text;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS is_sys_admin          boolean   NOT NULL DEFAULT false;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS failed_login_attempts integer   NOT NULL DEFAULT 0;
ALTER TABLE licenses ADD COLUMN IF NOT EXISTS locked_until          timestamp;

DO $$ BEGIN
  ALTER TABLE licenses ADD CONSTRAINT licenses_token_unique UNIQUE (token);
EXCEPTION WHEN duplicate_object THEN null;
END $$;

-- ── active_sessions ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS active_sessions (
  id          uuid      PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  license_id  uuid      NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  instance_id text      NOT NULL,
  expires_at  timestamp NOT NULL,
  created_at  timestamp NOT NULL DEFAULT now()
);

-- Migra character_name → instance_id em bancos antigos
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'active_sessions' AND column_name = 'character_name'
  ) THEN
    ALTER TABLE active_sessions ADD COLUMN IF NOT EXISTS instance_id text;
    UPDATE active_sessions SET instance_id = character_name WHERE instance_id IS NULL;
    ALTER TABLE active_sessions ALTER COLUMN instance_id SET NOT NULL;
    ALTER TABLE active_sessions DROP COLUMN character_name;
  END IF;
END $$;

-- ── macros ────────────────────────────────────────────────────────────────────
-- Macros globais — não vinculados a licença ou personagem.
-- screen: identifica qual tela usa este macro (único por tela).
--   Exemplos: "DRAGON_FIELD" (macro ativo da tela), "DRAGON_FIELD_CONFIG", "DRAGON_FIELD_ROUTE"
--   null = macro criado mas não vinculado a nenhuma tela ainda.

CREATE TABLE IF NOT EXISTS macros (
  id         uuid      PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  name       text      NOT NULL,
  screen     text      UNIQUE,
  config     jsonb     NOT NULL,
  updated_at timestamp NOT NULL DEFAULT now(),
  created_at timestamp NOT NULL DEFAULT now()
);

-- ── password_reset_codes ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS password_reset_codes (
  id         uuid      PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  license_id uuid      NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  code_hash  text      NOT NULL,
  expires_at timestamp NOT NULL,
  used       boolean   NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now()
);

-- ── limpeza de tabelas obsoletas ──────────────────────────────────────────────

DO $$
BEGIN
  -- Remove agent_logs (referencia characters, que também vai ser dropada)
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'agent_logs') THEN
    DROP TABLE agent_logs;
  END IF;

  -- Remove macro_configs (referencia characters)
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'macro_configs') THEN
    DROP TABLE macro_configs;
  END IF;

  -- Remove characters
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'characters') THEN
    DROP TABLE characters;
  END IF;
END $$;
