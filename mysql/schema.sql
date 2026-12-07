-- ============================================================================
-- wacrm (Girassol) — schema MySQL 8 traduzido das migrations Postgres
-- Fonte: repositório devasvalle/wacrm, pasta supabase/migrations, no commit
--        97f74e0 (04/12/2026) — fork já sincronizado com o upstream em 06/12/2026.
--        Foram lidas todas as 58 migrations (001 a 060; não existem 050 e 056).
--
-- O QUE FOI TRADUZIDO
--   - Todas as tabelas, colunas, chaves primárias/estrangeiras, UNIQUE e CHECKs
--     (salvo as exceções listadas abaixo). Tipos: UUID -> CHAR(36),
--     JSONB -> JSON, TIMESTAMPTZ -> DATETIME(6), NUMERIC mantido, BOOLEAN ok.
--   - Índices simples e únicos (59 no total, inclui índices em account_id e
--     chaves estrangeiras; 24 índices parciais/GIN foram omitidos — ver
--     "PENDÊNCIAS"). Defaults: gen_random_uuid() -> (UUID()),
--     now() -> CURRENT_TIMESTAMP(6). Colunas updated_at ganham
--     ON UPDATE CURRENT_TIMESTAMP(6), reproduzindo o trigger do Postgres.
--   - Coluna gerada phone_normalized (022) traduzida para
--     REGEXP_REPLACE(phone, '[^0-9]', ''). A unicidade de telefone por
--     conta (índice parcial 022) virou a coluna gerada
--     phone_normalized_unique + UNIQUE INDEX no passo 7 (07/12/2026).
--   - Tipo ENUM account_role_enum ('owner','admin','agent','viewer') traduzido
--     para ENUM MySQL.
--
-- O QUE FICOU DE FORA (e por quê) — ver "PENDÊNCIAS" no fim do arquivo
--   - RLS e policies (156 CREATE POLICY): MySQL não tem Row Level Security;
--     o isolamento por conta passa a ser filtro account_id no código (passo 4).
--   - Triggers PL/pgSQL (48) e a função update_updated_at_column (substituída
--     pelo ON UPDATE acima); demais triggers de carimbo de datas (passo 6/7).
--   - Funções Postgres (57 entradas, 40 distintas, incluindo as 9 RPCs
--     SECURITY DEFINER): viraram código TypeScript — 19 RPCs no passo 4
--     e o restante no passo 6 (FEITO em 06/12/2026; reconciliação em
--     wacrm/MYSQL-ADAPTATION.md). A lista completa está em "PENDÊNCIAS".
--   - Auth do Supabase (auth.users): criada aqui uma tabela mínima `users`
--     como alvo das chaves estrangeiras; o login próprio é o passo 3 —
--     FEITO em 06/12/2026: `users` ganhou `password_hash` (scrypt) e
--     `email_confirmed_at`, e foram criadas `sessions` (cookie assinado
--     com HMAC) e `password_resets` (token com SHA-256). Ver
--     wacrm/MYSQL-ADAPTATION.md, passo 3.
--   - Storage (buckets flow-media, chat-media, avatars): vira pasta local/S3
--     (passo 5).
--   - Realtime (publicação supabase_realtime): sem equivalente; usar polling.
--   - pgvector (coluna embedding): sem coluna de vetor no MySQL 8 —
--     o embedding virou JSON em `ai_knowledge_chunks` e a similaridade
--     de cosseno é calculada em TypeScript (passo 7, 07/12/2026).
--     Full-text tsvector: o FTS continua com LIKE (passo 4).
--   - Migrações de dados (INSERT/UPDATE/DELETE de dados existentes): não se
--     aplicam a um banco novo e vazio.
--
-- COMO USAR
--   mysql -u <usuario> -p <banco> < mysql-schema.sql
--   O arquivo é idempotente (CREATE TABLE IF NOT EXISTS / CREATE INDEX com
--   checagem por nome já existente) e pode ser rodado mais de uma vez.
--   Requer MySQL 8.0.13+ (defaults por expressão, CHECK aplicado, REGEXP_REPLACE).
-- ============================================================================

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- ----------------------------------------------------------------------------
-- Tabela `users`: alvo das chaves estrangeiras que no Postgres apontavam para
-- auth.users(id).
--
-- PASSO 3 (06/12/2026, login próprio — sem Supabase/Auth.js):
--   - `password_hash`: hash scrypt no formato `scrypt$<salt hex>$<hash hex>`
--     (ver src/lib/auth/password.ts). NULL = conta sem senha local.
--   - `email_confirmed_at`: preenchido no cadastro. Sem provedor de e-mail
--     configurado, a confirmação fica desativada e o usuário já nasce
--     confirmado; quando o provedor for decidido, o cadastro volta a
--     exigir confirmação antes de preencher esta coluna.
--
-- Banco já existente: rode estes ALTERs (o CREATE TABLE abaixo só vale
-- para banco novo):
--   ALTER TABLE `users` ADD COLUMN `password_hash` VARCHAR(255) NULL AFTER `email`;
--   ALTER TABLE `users` ADD COLUMN `email_confirmed_at` DATETIME(6) NULL AFTER `password_hash`;
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `users` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `email` VARCHAR(255) NOT NULL,
  `password_hash` VARCHAR(255) NULL,
  `email_confirmed_at` DATETIME(6) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `users_email_key` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `sessions` (PASSO 3, 06/12/2026 — login próprio)
-- Sessão do usuário: o navegador guarda um cookie httpOnly com o token
-- opaco assinado com HMAC-SHA256 (SESSION_SECRET); aqui fica só o
-- SHA-256 do token (`token_hash`), nunca o token em claro. Validade
-- de 30 dias, renovada a cada uso (deslizante). O logout apaga a linha.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sessions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `token_hash` CHAR(64) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `expires_at` DATETIME(6) NOT NULL,
  `last_seen_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `sessions_token_hash_key` (`token_hash`),
  KEY `sessions_user_id_idx` (`user_id`),
  KEY `sessions_expires_at_idx` (`expires_at`),
  CONSTRAINT `sessions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `password_resets` (PASSO 3, 06/12/2026 — login próprio)
-- Token de redefinição de senha: como nas sessões, só o SHA-256 do
-- token é guardado. Válido por 1h; `used_at` marca o consumo (uso
-- único — o segundo uso do mesmo link falha). Tokens antigos do
-- mesmo usuário são invalidados ao criar um novo.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `password_resets` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `token_hash` CHAR(64) NOT NULL,
  `expires_at` DATETIME(6) NOT NULL,
  `used_at` DATETIME(6) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `password_resets_token_hash_key` (`token_hash`),
  KEY `password_resets_user_id_idx` (`user_id`),
  CONSTRAINT `password_resets_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `profiles` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `profiles` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `full_name` TEXT NOT NULL,
  `email` TEXT NOT NULL,
  `avatar_url` TEXT,
  `role` TEXT DEFAULT 'user',
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `beta_features` JSON NOT NULL DEFAULT (JSON_ARRAY()),
  `account_id` CHAR(36) NOT NULL,
  `account_role` ENUM('owner','admin','agent','viewer') NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `profiles_user_id_key` (`user_id`),
  CONSTRAINT `profiles_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `profiles_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `contacts` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `contacts` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `phone` TEXT NOT NULL,
  `name` TEXT,
  `email` TEXT,
  `company` TEXT,
  `avatar_url` TEXT,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  `phone_normalized` TEXT GENERATED ALWAYS AS (REGEXP_REPLACE(phone, '[^0-9]', '')) STORED,
  -- PASSO 7 (07/12/2026): unicidade de telefone por conta. O MySQL não
  -- tem índice parcial (o índice 022 do Postgres, `WHERE
  -- phone_normalized <> ''`, foi omitido na tradução). O equivalente é
  -- esta coluna gerada: NULLIF transforma '' em NULL, e o índice
  -- UNIQUE ignora NULLs — vários contatos sem telefone são permitidos,
  -- mas dois com o mesmo telefone normalizado na mesma conta, não.
  -- O código já tratava a violação (isUniqueViolation, ER_DUP_ENTRY)
  -- como backstop de corrida; agora a trava existe no banco.
  -- Banco já existente (a coluna não é criada por CREATE TABLE IF NOT
  -- EXISTS): dedup primeiro (ver MYSQL-ADAPTATION.md, passo 7) e rode:
  --   ALTER TABLE `contacts` ADD COLUMN `phone_normalized_unique`
  --     VARCHAR(32) GENERATED ALWAYS AS (NULLIF(`phone_normalized`, ''))
  --     STORED;
  --   ALTER TABLE `contacts` ADD UNIQUE INDEX
  --     `idx_contacts_account_phone_unique` (`account_id`,
  --     `phone_normalized_unique`);
  `phone_normalized_unique` VARCHAR(32) GENERATED ALWAYS AS (NULLIF(`phone_normalized`, '')) STORED,
  `wa_user_id` TEXT,
  `wa_parent_user_id` TEXT,
  `wa_username` TEXT,
  PRIMARY KEY (`id`),
  CONSTRAINT `contacts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `contacts_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `tags` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `tags` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `color` TEXT NOT NULL DEFAULT '#3b82f6',
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `tags_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `tags_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `contact_tags` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `contact_tags` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `contact_id` CHAR(36) NOT NULL,
  `tag_id` CHAR(36) NOT NULL,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `contact_tags_contact_id_tag_id_key` (`contact_id`, `tag_id`),
  CONSTRAINT `contact_tags_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `contact_tags_tag_id_fkey` FOREIGN KEY (`tag_id`) REFERENCES `tags` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `custom_fields` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `custom_fields` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `field_name` TEXT NOT NULL,
  `field_type` TEXT NOT NULL DEFAULT 'text',
  `field_options` JSON,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `custom_fields_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `custom_fields_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `contact_custom_values` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `contact_custom_values` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `contact_id` CHAR(36) NOT NULL,
  `custom_field_id` CHAR(36) NOT NULL,
  `value` TEXT,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `contact_custom_values_contact_id_custom_field_id_key` (`contact_id`, `custom_field_id`),
  CONSTRAINT `contact_custom_values_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `contact_custom_values_custom_field_id_fkey` FOREIGN KEY (`custom_field_id`) REFERENCES `custom_fields` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `contact_notes` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `contact_notes` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `contact_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `note_text` TEXT NOT NULL,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `contact_notes_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `contact_notes_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `contact_notes_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `conversations` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `conversations` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `contact_id` CHAR(36) NOT NULL,
  `status` TEXT NOT NULL DEFAULT 'open',
  `assigned_agent_id` CHAR(36),
  `last_message_text` TEXT,
  `last_message_at` DATETIME(6),
  `unread_count` INT DEFAULT 0,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  `ai_autoreply_disabled` BOOLEAN NOT NULL DEFAULT FALSE,
  `ai_reply_count` INT NOT NULL DEFAULT 0,
  `ai_handoff_summary` TEXT,
  `first_inbound_at` DATETIME(6),
  `last_inbound_at` DATETIME(6),
  `last_reply_at` DATETIME(6),
  `closed_at` DATETIME(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `conversations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `conversations_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `conversations_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `conversations_status_check` CHECK (status IN ('open', 'pending', 'closed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `messages` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `messages` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `conversation_id` CHAR(36) NOT NULL,
  `sender_type` TEXT NOT NULL,
  `sender_id` CHAR(36),
  `content_type` TEXT NOT NULL DEFAULT 'text',
  `content_text` TEXT,
  `media_url` TEXT,
  `template_name` TEXT,
  `message_id` TEXT,
  `status` TEXT NOT NULL DEFAULT 'sent',
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `reply_to_message_id` CHAR(36),
  `interactive_reply_id` TEXT,
  `ai_generated` BOOLEAN NOT NULL DEFAULT FALSE,
  `interactive_payload` JSON,
  `media_type` TEXT,
  `error_code` INT,
  `error_title` TEXT,
  `error_details` TEXT,
  PRIMARY KEY (`id`),
  CONSTRAINT `messages_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `messages_reply_to_message_id_fkey` FOREIGN KEY (`reply_to_message_id`) REFERENCES `messages` (`id`) ON DELETE SET NULL,
  CONSTRAINT `messages_sender_type_check` CHECK (sender_type IN ('customer', 'agent', 'bot')),
  CONSTRAINT `messages_status_check` CHECK (status IN ('sending', 'sent', 'delivered', 'read', 'failed')),
  CONSTRAINT `messages_content_type_check` CHECK (content_type IN (
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive'
  ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `whatsapp_config` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `whatsapp_config` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `phone_number_id` TEXT NOT NULL,
  `waba_id` TEXT,
  `access_token` TEXT NOT NULL,
  `verify_token` TEXT,
  `status` TEXT NOT NULL DEFAULT 'disconnected',
  `connected_at` DATETIME(6),
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `registered_at` DATETIME(6),
  `subscribed_apps_at` DATETIME(6),
  `last_registration_error` TEXT,
  `account_id` CHAR(36) NOT NULL,
  `mirror_inbound_media` BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (`id`),
  UNIQUE KEY `whatsapp_config_phone_number_id_key` (`phone_number_id`),
  UNIQUE KEY `whatsapp_config_account_id_key` (`account_id`),
  CONSTRAINT `whatsapp_config_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `whatsapp_config_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `whatsapp_config_status_check` CHECK (status IN ('connected', 'disconnected'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `message_templates` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `message_templates` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `category` TEXT NOT NULL DEFAULT 'Marketing',
  `language` TEXT DEFAULT 'en_US',
  `header_type` TEXT,
  `header_content` TEXT,
  `body_text` TEXT NOT NULL,
  `footer_text` TEXT,
  `buttons` JSON,
  `status` TEXT DEFAULT 'DRAFT',
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `sample_values` JSON,
  `meta_template_id` TEXT,
  `rejection_reason` TEXT,
  `quality_score` TEXT,
  `header_handle` TEXT,
  `header_media_url` TEXT,
  `submission_error` TEXT,
  `last_submitted_at` DATETIME(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `message_templates_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `message_templates_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `message_templates_category_check` CHECK (category IN ('Marketing', 'Utility', 'Authentication')),
  CONSTRAINT `message_templates_header_type_check` CHECK (header_type IN ('text', 'image', 'video', 'document')),
  CONSTRAINT `message_templates_status_check` CHECK (status IN ('Draft', 'Pending', 'Approved', 'Rejected')),
  CONSTRAINT `message_templates_quality_score_check` CHECK (quality_score IS NULL OR quality_score IN ('GREEN', 'YELLOW', 'RED')),
  CONSTRAINT `message_templates_status_meta_check` CHECK (status IN (
        'DRAFT',
        'PENDING',
        'APPROVED',
        'REJECTED',
        'PAUSED',
        'DISABLED',
        'IN_APPEAL',
        'PENDING_DELETION'
      )),
  CONSTRAINT `message_templates_buttons_shape_check` CHECK (buttons IS NULL
        OR (
          JSON_TYPE(buttons) = 'ARRAY'
          AND JSON_LENGTH(buttons) <= 10
        ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `pipelines` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `pipelines` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `pipelines_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `pipelines_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `pipeline_stages` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `pipeline_stages` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `pipeline_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `position` INT NOT NULL DEFAULT 0,
  `color` TEXT NOT NULL DEFAULT '#3b82f6',
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `pipeline_stages_pipeline_id_fkey` FOREIGN KEY (`pipeline_id`) REFERENCES `pipelines` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `deals` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `deals` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `pipeline_id` CHAR(36) NOT NULL,
  `stage_id` CHAR(36) NOT NULL,
  `contact_id` CHAR(36),
  `conversation_id` CHAR(36),
  `title` TEXT NOT NULL,
  `value` DECIMAL(12,2) NOT NULL DEFAULT 0,
  `currency` TEXT DEFAULT 'USD',
  `notes` TEXT,
  `expected_close_date` DATE,
  `status` TEXT DEFAULT 'open',
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `assigned_to` CHAR(36),
  `account_id` CHAR(36) NOT NULL,
  `closed_at` DATETIME(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `deals_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `deals_pipeline_id_fkey` FOREIGN KEY (`pipeline_id`) REFERENCES `pipelines` (`id`) ON DELETE CASCADE,
  CONSTRAINT `deals_stage_id_fkey` FOREIGN KEY (`stage_id`) REFERENCES `pipeline_stages` (`id`),
  CONSTRAINT `deals_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations` (`id`),
  CONSTRAINT `deals_assigned_to_fkey` FOREIGN KEY (`assigned_to`) REFERENCES `profiles` (`id`) ON DELETE SET NULL,
  CONSTRAINT `deals_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `deals_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `deals_status_check` CHECK (status IN ('open', 'won', 'lost'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `broadcasts` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `broadcasts` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `template_name` TEXT NOT NULL,
  `template_language` TEXT NOT NULL DEFAULT 'en_US',
  `template_variables` JSON,
  `audience_filter` JSON,
  `scheduled_at` DATETIME(6),
  `status` TEXT NOT NULL DEFAULT 'draft',
  `total_recipients` INT DEFAULT 0,
  `sent_count` INT DEFAULT 0,
  `delivered_count` INT DEFAULT 0,
  `read_count` INT DEFAULT 0,
  `replied_count` INT DEFAULT 0,
  `failed_count` INT DEFAULT 0,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  `delivery_locked_at` DATETIME(6),
  `delivery_lease_until` DATETIME(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `broadcasts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `broadcasts_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `broadcasts_status_check` CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `broadcast_recipients` (criada em 001_initial_schema.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `broadcast_recipients` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `broadcast_id` CHAR(36) NOT NULL,
  `contact_id` CHAR(36),
  `status` TEXT NOT NULL DEFAULT 'pending',
  `sent_at` DATETIME(6),
  `delivered_at` DATETIME(6),
  `read_at` DATETIME(6),
  `replied_at` DATETIME(6),
  `error_message` TEXT,
  `created_at` DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  `whatsapp_message_id` TEXT,
  `template_params` JSON,
  PRIMARY KEY (`id`),
  CONSTRAINT `broadcast_recipients_broadcast_id_fkey` FOREIGN KEY (`broadcast_id`) REFERENCES `broadcasts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `broadcast_recipients_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `broadcast_recipients_status_check` CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'replied', 'failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `automations` (criada em 006_automations.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `automations` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `description` TEXT,
  `trigger_type` TEXT NOT NULL,
  `trigger_config` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `is_active` BOOLEAN NOT NULL DEFAULT FALSE,
  `execution_count` INT NOT NULL DEFAULT 0,
  `last_executed_at` DATETIME(6),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `automations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automations_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `automation_steps` (criada em 006_automations.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `automation_steps` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `automation_id` CHAR(36) NOT NULL,
  `parent_step_id` CHAR(36),
  `branch` TEXT,
  `step_type` TEXT NOT NULL,
  `step_config` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `position` INT NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `automation_steps_automation_id_fkey` FOREIGN KEY (`automation_id`) REFERENCES `automations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_steps_parent_step_id_fkey` FOREIGN KEY (`parent_step_id`) REFERENCES `automation_steps` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_steps_branch_check` CHECK (branch IN ('yes', 'no'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `automation_logs` (criada em 006_automations.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `automation_logs` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `automation_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `contact_id` CHAR(36),
  `trigger_event` TEXT NOT NULL,
  `steps_executed` JSON NOT NULL DEFAULT (JSON_ARRAY()),
  `status` TEXT NOT NULL,
  `error_message` TEXT,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `automation_logs_automation_id_fkey` FOREIGN KEY (`automation_id`) REFERENCES `automations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_logs_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_logs_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `automation_logs_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_logs_status_check` CHECK (status IN ('success', 'partial', 'failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `automation_pending_executions` (criada em 006_automations.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `automation_pending_executions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `automation_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `contact_id` CHAR(36),
  `log_id` CHAR(36),
  `parent_step_id` CHAR(36),
  `branch` TEXT,
  `next_step_position` INT NOT NULL,
  `context` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `status` TEXT NOT NULL DEFAULT 'pending',
  `run_at` DATETIME(6) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  `claimed_at` DATETIME(6),
  `parked_step_id` CHAR(36),
  PRIMARY KEY (`id`),
  CONSTRAINT `automation_pending_executions_automation_id_fkey` FOREIGN KEY (`automation_id`) REFERENCES `automations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_pending_executions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_pending_executions_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `automation_pending_executions_log_id_fkey` FOREIGN KEY (`log_id`) REFERENCES `automation_logs` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_pending_executions_parent_step_id_fkey` FOREIGN KEY (`parent_step_id`) REFERENCES `automation_steps` (`id`) ON DELETE SET NULL,
  CONSTRAINT `automation_pending_executions_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `automation_pending_executions_branch_check` CHECK (branch IN ('yes', 'no')),
  CONSTRAINT `automation_pending_executions_status_check` CHECK (status IN (
    'pending', 'running', 'done', 'failed',
    'awaiting_reply', 'expired', 'superseded'
  ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `message_reactions` (criada em 009_message_actions.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `message_reactions` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `message_id` CHAR(36) NOT NULL,
  `conversation_id` CHAR(36) NOT NULL,
  `actor_type` TEXT NOT NULL,
  `actor_id` CHAR(36),
  `emoji` TEXT NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `message_reactions_message_id_actor_type_actor_id_key` (`message_id`, `actor_type`, `actor_id`),
  CONSTRAINT `message_reactions_message_id_fkey` FOREIGN KEY (`message_id`) REFERENCES `messages` (`id`) ON DELETE CASCADE,
  CONSTRAINT `message_reactions_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `message_reactions_actor_type_check` CHECK (actor_type IN ('customer', 'agent'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `flows` (criada em 010_flows.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `flows` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `user_id` CHAR(36) NOT NULL,
  `name` TEXT NOT NULL,
  `description` TEXT,
  `status` TEXT NOT NULL DEFAULT 'draft',
  `trigger_type` TEXT NOT NULL,
  `trigger_config` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `entry_node_id` TEXT,
  `fallback_policy` JSON NOT NULL DEFAULT '{"on_unknown_reply":"reprompt","max_reprompts":2,"on_timeout_hours":24,"on_exhaust":"handoff"}',
  `execution_count` INT NOT NULL DEFAULT 0,
  `last_executed_at` DATETIME(6),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `account_id` CHAR(36) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `flows_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flows_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flows_status_check` CHECK (status IN ('draft', 'active', 'archived')),
  CONSTRAINT `flows_trigger_type_check` CHECK (trigger_type IN ('keyword', 'first_inbound_message', 'manual'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `flow_nodes` (criada em 010_flows.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `flow_nodes` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `flow_id` CHAR(36) NOT NULL,
  `node_key` TEXT NOT NULL,
  `node_type` TEXT NOT NULL,
  `config` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `position_x` INT NOT NULL DEFAULT 0,
  `position_y` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `flow_nodes_flow_id_node_key_key` (`flow_id`, `node_key`),
  CONSTRAINT `flow_nodes_flow_id_fkey` FOREIGN KEY (`flow_id`) REFERENCES `flows` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flow_nodes_node_type_check` CHECK (node_type IN (
    'start',
    'send_buttons',
    'send_list',
    'send_message',
    'send_media',
    'collect_input',
    'condition',
    'set_tag',
    'handoff',
    'http_fetch',
    'end'
  ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `flow_runs` (criada em 010_flows.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `flow_runs` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `flow_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `contact_id` CHAR(36),
  `conversation_id` CHAR(36),
  `status` TEXT NOT NULL DEFAULT 'active',
  `current_node_key` TEXT,
  `last_prompt_message_id` CHAR(36),
  `vars` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `reprompt_count` INT NOT NULL DEFAULT 0,
  `started_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `last_advanced_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `ended_at` DATETIME(6),
  `end_reason` TEXT,
  `account_id` CHAR(36) NOT NULL,
  `transition_seq` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  CONSTRAINT `flow_runs_flow_id_fkey` FOREIGN KEY (`flow_id`) REFERENCES `flows` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flow_runs_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flow_runs_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `flow_runs_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations` (`id`) ON DELETE SET NULL,
  CONSTRAINT `flow_runs_last_prompt_message_id_fkey` FOREIGN KEY (`last_prompt_message_id`) REFERENCES `messages` (`id`) ON DELETE SET NULL,
  CONSTRAINT `flow_runs_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flow_runs_status_check` CHECK (status IN (
    'active', 'completed', 'handed_off', 'timed_out',
    'paused_by_agent', 'cancelled', 'failed'
  ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `flow_run_events` (criada em 010_flows.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `flow_run_events` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `flow_run_id` CHAR(36) NOT NULL,
  `event_type` TEXT NOT NULL,
  `node_key` TEXT,
  `payload` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `flow_run_events_flow_run_id_fkey` FOREIGN KEY (`flow_run_id`) REFERENCES `flow_runs` (`id`) ON DELETE CASCADE,
  CONSTRAINT `flow_run_events_event_type_check` CHECK (event_type IN (
    'started',
    'node_entered',
    'message_sent',
    'reply_received',
    'fallback_fired',
    'handoff',
    'timeout',
    'error',
    'completed'
  ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `accounts` (criada em 017_account_sharing.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `accounts` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `name` TEXT NOT NULL,
  `owner_user_id` CHAR(36) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `default_currency` TEXT NOT NULL DEFAULT 'USD',
  `reply_target_minutes` INT NOT NULL DEFAULT 5,
  PRIMARY KEY (`id`),
  CONSTRAINT `accounts_owner_user_id_fkey` FOREIGN KEY (`owner_user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `accounts_default_currency_format` CHECK (REGEXP_LIKE(default_currency, '^[A-Z]{3}$')),
  CONSTRAINT `accounts_reply_target_minutes_range` CHECK (reply_target_minutes BETWEEN 1 AND 1440)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `account_invitations` (criada em 017_account_sharing.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `account_invitations` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `token_hash` TEXT NOT NULL,
  `role` ENUM('owner','admin','agent','viewer') NOT NULL,
  `created_by_user_id` CHAR(36),
  `label` TEXT,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `expires_at` DATETIME(6) NOT NULL,
  `accepted_at` DATETIME(6),
  `accepted_by_user_id` CHAR(36),
  PRIMARY KEY (`id`),
  UNIQUE KEY `account_invitations_token_hash_key` (`token_hash`),
  CONSTRAINT `account_invitations_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `account_invitations_created_by_user_id_fkey` FOREIGN KEY (`created_by_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `account_invitations_accepted_by_user_id_fkey` FOREIGN KEY (`accepted_by_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `account_invitations_role_check` CHECK (role <> 'owner')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `member_presence` (criada em 024_member_presence.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `member_presence` (
  `user_id` CHAR(36) NOT NULL,
  `account_id` CHAR(36) NOT NULL,
  `status` TEXT NOT NULL DEFAULT 'online',
  `last_seen_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`user_id`),
  CONSTRAINT `member_presence_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `member_presence_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `member_presence_status_check` CHECK (status IN ('online', 'away'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `api_keys` (criada em 026_api_keys.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `api_keys` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `created_by` CHAR(36),
  `name` TEXT NOT NULL,
  `key_prefix` TEXT NOT NULL,
  `key_hash` TEXT NOT NULL,
  `scopes` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `last_used_at` DATETIME(6),
  `expires_at` DATETIME(6),
  `revoked_at` DATETIME(6),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `api_keys_key_hash_key` (`key_hash`),
  CONSTRAINT `api_keys_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `api_keys_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `notifications` (criada em 027_notifications.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `notifications` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `type` TEXT NOT NULL DEFAULT 'conversation_assigned',
  `conversation_id` CHAR(36),
  `contact_id` CHAR(36),
  `actor_user_id` CHAR(36),
  `title` TEXT NOT NULL,
  `body` TEXT,
  `read_at` DATETIME(6),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `notifications_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `notifications_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `notifications_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations` (`id`) ON DELETE CASCADE,
  CONSTRAINT `notifications_contact_id_fkey` FOREIGN KEY (`contact_id`) REFERENCES `contacts` (`id`) ON DELETE SET NULL,
  CONSTRAINT `notifications_actor_user_id_fkey` FOREIGN KEY (`actor_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `notifications_type_check` CHECK (type IN ('conversation_assigned'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `webhook_endpoints` (criada em 028_webhook_endpoints.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `webhook_endpoints` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `created_by` CHAR(36),
  `url` TEXT NOT NULL,
  `secret` TEXT NOT NULL,
  `events` JSON NOT NULL DEFAULT (JSON_OBJECT()),
  `is_active` BOOLEAN NOT NULL DEFAULT TRUE,
  `last_delivery_at` DATETIME(6),
  `failure_count` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `webhook_endpoints_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `webhook_endpoints_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `ai_configs` (criada em 029_ai_reply.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `ai_configs` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `created_by` CHAR(36),
  `provider` TEXT NOT NULL,
  `model` TEXT NOT NULL,
  `api_key` TEXT NOT NULL,
  `system_prompt` TEXT,
  `is_active` BOOLEAN NOT NULL DEFAULT FALSE,
  `auto_reply_enabled` BOOLEAN NOT NULL DEFAULT FALSE,
  `auto_reply_max_per_conversation` INT NOT NULL DEFAULT 3,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  `embeddings_api_key` TEXT,
  `handoff_agent_id` CHAR(36),
  `base_url` TEXT,
  PRIMARY KEY (`id`),
  UNIQUE KEY `ai_configs_account_id_key` (`account_id`),
  CONSTRAINT `ai_configs_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ai_configs_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `ai_configs_handoff_agent_id_fkey` FOREIGN KEY (`handoff_agent_id`) REFERENCES `users` (`id`) ON DELETE SET NULL,
  CONSTRAINT `ai_configs_auto_reply_max_per_conversation_check` CHECK (auto_reply_max_per_conversation BETWEEN 1 AND 20),
  CONSTRAINT `ai_configs_provider_check` CHECK (provider IN ('openai', 'anthropic', 'openai_compatible')),
  CONSTRAINT `ai_configs_openai_compatible_base_url_check` CHECK (provider <> 'openai_compatible'
    OR (base_url IS NOT NULL AND TRIM(base_url) <> ''))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `ai_knowledge_documents` (criada em 030_ai_knowledge.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `ai_knowledge_documents` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `created_by` CHAR(36),
  `title` TEXT NOT NULL,
  `content` TEXT NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `ai_knowledge_documents_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ai_knowledge_documents_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `ai_knowledge_chunks` (criada em 030_ai_knowledge.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `ai_knowledge_chunks` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `document_id` CHAR(36) NOT NULL,
  `account_id` CHAR(36) NOT NULL,
  `chunk_index` INT NOT NULL DEFAULT 0,
  `content` TEXT NOT NULL,
  -- PASSO 7 (07/12/2026): embedding do chunk (OpenAI
  -- text-embedding-3-small, 1536 dims) guardado como JSON — o MySQL 8
  -- não tem coluna de vetor (pgvector). A similaridade de cosseno é
  -- calculada em TypeScript (src/lib/ai/similarity.ts) no RPC
  -- `match_ai_knowledge_semantic`. Chunks sem embedding (NULL) ficam
  -- fora da busca semântica e continuam cobertos pelo FTS.
  -- Banco já existente:
  --   ALTER TABLE `ai_knowledge_chunks` ADD COLUMN `embedding` JSON NULL;
  -- Documentos ingeridos antes do passo 7 só ganham embedding quando
  -- forem re-salvos (o ingest re-embeda o documento inteiro).
  `embedding` JSON NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `ai_knowledge_chunks_document_id_fkey` FOREIGN KEY (`document_id`) REFERENCES `ai_knowledge_documents` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ai_knowledge_chunks_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `ai_usage_log` (criada em 033_ai_reply_polish.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `ai_usage_log` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `conversation_id` CHAR(36),
  `mode` TEXT NOT NULL,
  `provider` TEXT NOT NULL,
  `model` TEXT NOT NULL,
  `prompt_tokens` INT NOT NULL DEFAULT 0,
  `completion_tokens` INT NOT NULL DEFAULT 0,
  `total_tokens` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `ai_usage_log_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ai_usage_log_conversation_id_fkey` FOREIGN KEY (`conversation_id`) REFERENCES `conversations` (`id`) ON DELETE SET NULL,
  CONSTRAINT `ai_usage_log_mode_check` CHECK (mode IN ('auto_reply', 'draft')),
  CONSTRAINT `ai_usage_log_provider_check` CHECK (provider IN ('openai', 'anthropic', 'openai_compatible'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `quick_replies` (criada em 035_interactive_messages.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `quick_replies` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `user_id` CHAR(36) NOT NULL,
  `title` TEXT NOT NULL,
  `kind` TEXT NOT NULL DEFAULT 'text',
  `content_text` TEXT,
  `interactive_payload` JSON,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  CONSTRAINT `quick_replies_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `quick_replies_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `quick_replies_kind_check` CHECK (kind IN ('text', 'interactive')),
  CONSTRAINT `quick_replies_content_matches_kind` CHECK ((kind = 'text' AND content_text IS NOT NULL AND TRIM(content_text) <> '')
    OR (kind = 'interactive' AND interactive_payload IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Tabela `pending_message_statuses` (criada em 054_webhook_status_integrity.sql)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `pending_message_statuses` (
  `id` CHAR(36) NOT NULL DEFAULT (UUID()),
  `account_id` CHAR(36) NOT NULL,
  `wamid` TEXT NOT NULL,
  `status` TEXT NOT NULL,
  `error_code` INT,
  `error_title` TEXT,
  `error_details` TEXT,
  `status_at` DATETIME(6),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `pending_message_statuses_account_wamid_status_key` (`account_id`, `wamid`, `status`),
  CONSTRAINT `pending_message_statuses_account_id_fkey` FOREIGN KEY (`account_id`) REFERENCES `accounts` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- Índices
-- ----------------------------------------------------------------------------
CREATE INDEX `idx_contacts_user_id` ON `contacts` (`user_id`);
CREATE INDEX `idx_contacts_phone` ON `contacts` (`phone`);
CREATE INDEX `idx_contact_tags_contact` ON `contact_tags` (`contact_id`);
CREATE INDEX `idx_contact_tags_tag` ON `contact_tags` (`tag_id`);
CREATE INDEX `idx_conversations_user_id` ON `conversations` (`user_id`);
CREATE INDEX `idx_conversations_contact_id` ON `conversations` (`contact_id`);
CREATE INDEX `idx_messages_conversation` ON `messages` (`conversation_id`);
CREATE INDEX `idx_messages_message_id` ON `messages` (`message_id`);
CREATE INDEX `idx_pipeline_stages_pipeline` ON `pipeline_stages` (`pipeline_id`);
CREATE INDEX `idx_deals_pipeline` ON `deals` (`pipeline_id`);
CREATE INDEX `idx_deals_stage` ON `deals` (`stage_id`);
CREATE INDEX `idx_broadcast_recipients_broadcast` ON `broadcast_recipients` (`broadcast_id`);
CREATE INDEX `idx_deals_assigned_to` ON `deals` (`assigned_to`);
CREATE INDEX `idx_broadcast_recipients_broadcast_status` ON `broadcast_recipients` (`broadcast_id`, `status`);
CREATE INDEX `idx_automations_user_id` ON `automations` (`user_id`);
CREATE INDEX `idx_automation_steps_automation_id` ON `automation_steps` (`automation_id`, `position`);
CREATE INDEX `idx_automation_logs_automation` ON `automation_logs` (`automation_id`, `created_at`);
CREATE INDEX `idx_automation_logs_user` ON `automation_logs` (`user_id`);
CREATE INDEX `idx_message_reactions_conversation` ON `message_reactions` (`conversation_id`);
CREATE INDEX `idx_message_reactions_message` ON `message_reactions` (`message_id`);
CREATE INDEX `idx_flow_nodes_flow` ON `flow_nodes` (`flow_id`);
CREATE INDEX `idx_flow_runs_flow_started` ON `flow_runs` (`flow_id`, `started_at`);
CREATE INDEX `idx_flow_run_events_run_type` ON `flow_run_events` (`flow_run_id`, `event_type`);
CREATE INDEX `idx_flow_run_events_run_time` ON `flow_run_events` (`flow_run_id`, `created_at`);
CREATE UNIQUE INDEX `message_templates_user_name_language_key` ON `message_templates` (`user_id`, `name`, `language`);
CREATE UNIQUE INDEX `idx_accounts_one_per_owner` ON `accounts` (`owner_user_id`);
CREATE INDEX `idx_profiles_account_role` ON `profiles` (`account_id`, `account_role`);
CREATE INDEX `idx_contacts_account` ON `contacts` (`account_id`);
-- PASSO 7: unicidade de telefone por conta (equivalente ao índice
-- parcial 022 do Postgres — ver coluna `phone_normalized_unique`).
CREATE UNIQUE INDEX `idx_contacts_account_phone_unique` ON `contacts` (`account_id`, `phone_normalized_unique`);
CREATE INDEX `idx_tags_account` ON `tags` (`account_id`);
CREATE INDEX `idx_custom_fields_account` ON `custom_fields` (`account_id`);
CREATE INDEX `idx_contact_notes_account` ON `contact_notes` (`account_id`);
CREATE INDEX `idx_conversations_account` ON `conversations` (`account_id`);
CREATE INDEX `idx_whatsapp_config_account` ON `whatsapp_config` (`account_id`);
CREATE INDEX `idx_message_templates_account` ON `message_templates` (`account_id`);
CREATE INDEX `idx_pipelines_account` ON `pipelines` (`account_id`);
CREATE INDEX `idx_deals_account` ON `deals` (`account_id`);
CREATE INDEX `idx_broadcasts_account` ON `broadcasts` (`account_id`);
CREATE INDEX `idx_automations_account` ON `automations` (`account_id`);
CREATE INDEX `idx_automation_logs_account` ON `automation_logs` (`account_id`);
CREATE INDEX `idx_automation_pending_account` ON `automation_pending_executions` (`account_id`);
CREATE INDEX `idx_flows_account` ON `flows` (`account_id`);
CREATE INDEX `idx_flow_runs_account` ON `flow_runs` (`account_id`);
CREATE INDEX `member_presence_account_idx` ON `member_presence` (`account_id`);
CREATE INDEX `api_keys_account_id_idx` ON `api_keys` (`account_id`);
CREATE INDEX `api_keys_key_hash_idx` ON `api_keys` (`key_hash`);
CREATE INDEX `idx_notifications_user_created` ON `notifications` (`user_id`, `created_at`);
CREATE INDEX `webhook_endpoints_account_id_idx` ON `webhook_endpoints` (`account_id`);
CREATE INDEX `ai_knowledge_documents_account_id_idx` ON `ai_knowledge_documents` (`account_id`);
CREATE INDEX `ai_knowledge_chunks_account_id_idx` ON `ai_knowledge_chunks` (`account_id`);
CREATE INDEX `ai_knowledge_chunks_document_id_idx` ON `ai_knowledge_chunks` (`document_id`);
-- PASSO 7: o índice HNSW do pgvector (`embedding vector_cosine_ops`)
-- não existe no MySQL 8 — a linha original aqui era sintaxe Postgres
-- e inválida neste arquivo. Vetores não são indexáveis para busca por
-- cosseno no MySQL 8; a similaridade é calculada em TypeScript
-- (src/lib/ai/similarity.ts) sobre os chunks da conta. A base de
-- conhecimento de uma loja tem poucos chunks, então o scan é barato.
-- (A linha inválida foi removida em 07/12/2026.)
CREATE INDEX `idx_ai_usage_log_account_created` ON `ai_usage_log` (`account_id`, `created_at`);
CREATE INDEX `idx_quick_replies_account` ON `quick_replies` (`account_id`);
CREATE UNIQUE INDEX `idx_conversations_account_contact` ON `conversations` (`account_id`, `contact_id`);
CREATE UNIQUE INDEX `idx_messages_conversation_message_id` ON `messages` (`conversation_id`, `message_id`);
CREATE INDEX `idx_pending_message_statuses_created_at` ON `pending_message_statuses` (`created_at`);
CREATE UNIQUE INDEX `message_templates_account_name_language_key` ON `message_templates` (`account_id`, `name`, `language`);
CREATE INDEX `idx_messages_conversation_created` ON `messages` (`conversation_id`, `created_at`);
CREATE INDEX `idx_conversations_account_created` ON `conversations` (`account_id`, `created_at`);

SET FOREIGN_KEY_CHECKS = 1;

-- ============================================================================
-- PENDÊNCIAS (o que este arquivo NÃO cobre)
-- ============================================================================
-- [drop-constraint-noop] 002_pipelines_enhancements.sql: DROP CONSTRAINT deals_status_check em deals — constraint não estava no modelo (provável no-op)
-- [indice-omitido] 003_broadcast_recipient_wamid.sql: índice parcial idx_broadcast_recipients_wamid em broadcast_recipients omitido — MySQL não tem índice parcial
-- [indice-omitido] 006_automations.sql: índice parcial idx_automations_active_trigger em automations omitido — MySQL não tem índice parcial
-- [indice-omitido] 006_automations.sql: índice parcial idx_automation_steps_parent em automation_steps omitido — MySQL não tem índice parcial
-- [indice-omitido] 006_automations.sql: índice parcial idx_automation_pending_due em automation_pending_executions omitido — MySQL não tem índice parcial
-- [indice-omitido] 009_message_actions.sql: índice parcial idx_messages_reply_to em messages omitido — MySQL não tem índice parcial
-- [indice-omitido] 010_flows.sql: índice parcial idx_flows_active_trigger em flows omitido — MySQL não tem índice parcial
-- [indice-omitido] 010_flows.sql: índice parcial idx_one_active_run_per_contact em flow_runs omitido — MySQL não tem índice parcial
-- [indice-omitido] 010_flows.sql: índice parcial idx_flow_runs_active_advanced em flow_runs omitido — MySQL não tem índice parcial
-- [indice-omitido] 014_message_templates_meta_integration.sql: índice parcial idx_message_templates_meta_template_id em message_templates omitido — MySQL não tem índice parcial
-- [indice-omitido] 015_whatsapp_config_registration.sql: índice parcial idx_whatsapp_config_registered_at em whatsapp_config omitido — MySQL não tem índice parcial
-- [indice-omitido] 017_account_sharing.sql: índice parcial idx_account_invitations_account_pending em account_invitations omitido — MySQL não tem índice parcial
-- [indice-omitido] 017_account_sharing.sql: índice parcial idx_one_active_run_per_contact em flow_runs omitido — MySQL não tem índice parcial
-- [indice-omitido] 020_account_sharing_followups.sql: índice parcial idx_automations_account_active_trigger em automations omitido — MySQL não tem índice parcial
-- [indice-omitido] 020_account_sharing_followups.sql: índice parcial idx_flows_account_active em flows omitido — MySQL não tem índice parcial
-- [drop-constraint-noop] 021_account_default_currency.sql: DROP CONSTRAINT accounts_default_currency_format em accounts — constraint não estava no modelo (provável no-op)
-- [passo-7] 022_contact_phone_dedup.sql: índice parcial idx_contacts_account_phone_normalized resolvido — coluna gerada phone_normalized_unique (NULLIF) + UNIQUE INDEX idx_contacts_account_phone_unique (mesma semântica: '' vira NULL e não conflita)
-- [indice-omitido] 027_notifications.sql: índice parcial idx_notifications_user_unread em notifications omitido — MySQL não tem índice parcial
-- [coluna-omitida] 030_ai_knowledge.sql: tabela ai_knowledge_chunks, coluna fts omitida — full-text tsvector/tsquery (adiado; FTS em LIKE desde o passo 4)
-- [passo-7] 030_ai_knowledge.sql: tabela ai_knowledge_chunks, coluna embedding agora JSON NULL (não mais omitida); similaridade de cosseno em TypeScript (src/lib/ai/similarity.ts). A linha CREATE INDEX com sintaxe pgvector (`embedding vector_cosine_ops`) foi removida — era inválida em MySQL.
-- [indice-omitido] 030_ai_knowledge.sql: índice ai_knowledge_chunks_fts_idx em ai_knowledge_chunks omitido — GIN/full-text Postgres
-- [indice-omitido] 040_contact_business_scoped_user_id.sql: índice parcial idx_contacts_account_wa_user_id em contacts omitido — MySQL não tem índice parcial
-- [indice-omitido] 045_automation_wait_for_reply.sql: índice parcial idx_automation_pending_awaiting_reply em automation_pending_executions omitido — MySQL não tem índice parcial
-- [drop-constraint-noop] 046_ai_openai_compatible.sql: DROP CONSTRAINT ai_configs_openai_compatible_base_url_check em ai_configs — constraint não estava no modelo (provável no-op)
-- [drop-constraint-noop] 048_quick_reply_content_matches_kind.sql: DROP CONSTRAINT quick_replies_content_matches_kind em quick_replies — constraint não estava no modelo (provável no-op)
-- [indice-omitido] 051_automation_pending_integrity.sql: índice parcial idx_automation_pending_stalled em automation_pending_executions omitido — MySQL não tem índice parcial
-- [indice-omitido] 054_webhook_status_integrity.sql: índice parcial idx_message_reactions_one_agent_reaction em message_reactions omitido — MySQL não tem índice parcial
-- [drop-constraint-noop] 059_dashboard_overview.sql: DROP CONSTRAINT accounts_reply_target_minutes_range em accounts — constraint não estava no modelo (provável no-op)
-- [indice-omitido] 059_dashboard_overview.sql: índice parcial idx_conversations_account_closed em conversations omitido — MySQL não tem índice parcial
-- [indice-omitido] 059_dashboard_overview.sql: índice parcial idx_conversations_account_awaiting em conversations omitido — MySQL não tem índice parcial
-- [indice-omitido] 059_dashboard_overview.sql: índice parcial idx_deals_account_closed em deals omitido — MySQL não tem índice parcial
--
-- Funções RPC/funções Postgres omitidas (57):
--   001_initial_schema.sql: update_updated_at_column — update_updated_at_column()
--   001_initial_schema.sql: handle_new_user — public.handle_new_user()
--   003_broadcast_recipient_wamid.sql: recompute_broadcast_counts — public.recompute_broadcast_counts(bid UUID)
--   003_broadcast_recipient_wamid.sql: broadcast_recipient_aggregate_trigger — public.broadcast_recipient_aggregate_trigger()
--   005_broadcast_counts_incremental.sql: _bcast_bump — public._bcast_bump(bid UUID, col TEXT, delta INT)
--   005_broadcast_counts_incremental.sql: _bcast_cols_for_status — public._bcast_cols_for_status(s TEXT)
--   005_broadcast_counts_incremental.sql: broadcast_recipient_aggregate_trigger — public.broadcast_recipient_aggregate_trigger()
--   005_broadcast_counts_incremental.sql: recompute_broadcast_counts — public.recompute_broadcast_counts(bid UUID)
--   007_automations_increment_counter.sql: increment_automation_execution_count — increment_automation_execution_count(p_automation_id UUID)
--   012_flows_increment_counter.sql: increment_flow_execution_count — increment_flow_execution_count(p_flow_id UUID)
--   017_account_sharing.sql: is_account_member — is_account_member(
--   017_account_sharing.sql: handle_new_user — public.handle_new_user()
--   018_account_member_rpcs.sql: set_member_role — public.set_member_role(
--   018_account_member_rpcs.sql: remove_account_member — public.remove_account_member(
--   018_account_member_rpcs.sql: transfer_account_ownership — public.transfer_account_ownership(
--   019_invitation_rpcs.sql: peek_invitation — public.peek_invitation(
--   019_invitation_rpcs.sql: redeem_invitation — public.redeem_invitation(
--   022_contact_phone_dedup.sql: merge_duplicate_contacts — public.merge_duplicate_contacts()
--   024_member_presence.sql: touch_presence — public.touch_presence(
--   025_filter_contacts_by_tags.sql: filter_contacts_by_tags — public.filter_contacts_by_tags(
--   027_notifications.sql: notify_conversation_assigned — notify_conversation_assigned()
--   028_webhook_endpoints.sql: record_webhook_failure — public.record_webhook_failure(
--   029_ai_reply.sql: update_ai_configs_updated_at — public.update_ai_configs_updated_at()
--   029_ai_reply.sql: claim_ai_reply_slot — public.claim_ai_reply_slot(
--   030_ai_knowledge.sql: update_ai_knowledge_documents_updated_at — public.update_ai_knowledge_documents_updated_at()
--   030_ai_knowledge.sql: match_ai_knowledge_fts — public.match_ai_knowledge_fts(
--   030_ai_knowledge.sql: match_ai_knowledge_semantic — public.match_ai_knowledge_semantic(
--   032_fix_ai_knowledge_membership.sql: match_ai_knowledge_fts — public.match_ai_knowledge_fts(
--   032_fix_ai_knowledge_membership.sql: match_ai_knowledge_semantic — public.match_ai_knowledge_semantic(
--   034_fix_profiles_update_rls.sql: enforce_profile_privilege_columns — public.enforce_profile_privilege_columns()
--   036_conversation_contact_dedup.sql: merge_duplicate_conversations — public.merge_duplicate_conversations()
--   037_webhook_broadcast_reliability.sql: bump_conversation_on_inbound — public.bump_conversation_on_inbound(
--   037_webhook_broadcast_reliability.sql: create_broadcast_with_recipients — public.create_broadcast_with_recipients(
--   038_broadcast_resume.sql: create_broadcast_with_recipients — public.create_broadcast_with_recipients(
--   041_fix_broadcast_contact_id_ambiguity.sql: create_broadcast_with_recipients — public.create_broadcast_with_recipients(
--   047_account_membership_integrity.sql: enforce_account_identity_columns — public.enforce_account_identity_columns()
--   047_account_membership_integrity.sql: set_member_role — public.set_member_role(
--   047_account_membership_integrity.sql: remove_account_member — public.remove_account_member(
--   047_account_membership_integrity.sql: transfer_account_ownership — public.transfer_account_ownership(
--   047_account_membership_integrity.sql: redeem_invitation — public.redeem_invitation(
--   049_broadcast_params_jsonb.sql: create_broadcast_with_recipients — public.create_broadcast_with_recipients(
--   052_flow_run_integrity.sql: replace_flow_nodes — public.replace_flow_nodes(
--   053_ai_reply_integrity.sql: claim_ai_reply_slot — public.claim_ai_reply_slot(
--   053_ai_reply_integrity.sql: match_ai_knowledge_fts — public.match_ai_knowledge_fts(
--   055_authz_membership_holes.sql: enforce_profile_privilege_columns — public.enforce_profile_privilege_columns()
--   055_authz_membership_holes.sql: enforce_conversation_assignee_membership — public.enforce_conversation_assignee_membership()
--   055_authz_membership_holes.sql: notify_conversation_assigned — public.notify_conversation_assigned()
--   055_authz_membership_holes.sql: remove_account_member — public.remove_account_member(
--   058_engine_race_gaps.sql: replace_flow_graph — public.replace_flow_graph(
--   058_engine_race_gaps.sql: list_timed_out_flow_runs — public.list_timed_out_flow_runs(
--   058_engine_race_gaps.sql: acquire_broadcast_delivery_lease — public.acquire_broadcast_delivery_lease(
--   058_engine_race_gaps.sql: renew_broadcast_delivery_lease — public.renew_broadcast_delivery_lease(
--   058_engine_race_gaps.sql: broadcast_delivery_in_flight — public.broadcast_delivery_in_flight(
--   059_dashboard_overview.sql: track_conversation_message_times — public.track_conversation_message_times()
--   059_dashboard_overview.sql: stamp_conversation_closed_at — public.stamp_conversation_closed_at()
--   059_dashboard_overview.sql: stamp_deal_closed_at — public.stamp_deal_closed_at()
--   059_dashboard_overview.sql: dashboard_overview — public.dashboard_overview(
--
-- Triggers omitidos (24):
--   001_initial_schema.sql: set_updated_at ON profiles
--   001_initial_schema.sql: set_updated_at ON contacts
--   001_initial_schema.sql: set_updated_at ON conversations
--   001_initial_schema.sql: set_updated_at ON whatsapp_config
--   001_initial_schema.sql: set_updated_at ON message_templates
--   001_initial_schema.sql: set_updated_at ON deals
--   001_initial_schema.sql: set_updated_at ON broadcasts
--   001_initial_schema.sql: on_auth_user_created ON users
--   003_broadcast_recipient_wamid.sql: broadcast_recipients_aggregate ON broadcast_recipients
--   006_automations.sql: set_updated_at ON automations
--   010_flows.sql: set_updated_at ON flows
--   017_account_sharing.sql: set_updated_at ON accounts
--   017_account_sharing.sql: on_auth_user_created ON users
--   027_notifications.sql: on_conversation_assigned ON conversations
--   029_ai_reply.sql: ai_configs_updated_at ON ai_configs
--   030_ai_knowledge.sql: ai_knowledge_documents_updated_at ON ai_knowledge_documents
--   034_fix_profiles_update_rls.sql: enforce_profile_privilege_columns ON profiles
--   035_interactive_messages.sql: set_updated_at ON quick_replies
--   047_account_membership_integrity.sql: enforce_account_identity_columns ON accounts
--   055_authz_membership_holes.sql: enforce_profile_privilege_columns ON profiles
--   055_authz_membership_holes.sql: enforce_conversation_assignee_membership ON conversations
--   059_dashboard_overview.sql: messages_track_conversation_times ON messages
--   059_dashboard_overview.sql: conversations_stamp_closed_at ON conversations
--   059_dashboard_overview.sql: deals_stamp_closed_at ON deals

--
-- PRÓXIMOS PASSOS (ordem sugerida)
--   1. Rodar este arquivo num MySQL 8 vazio e conferir erros.
--   2. Passo 3 — Auth: FEITO em 06/12/2026 (login próprio com scrypt +
--      sessões em MySQL + cookie HMAC; ver wacrm/MYSQL-ADAPTATION.md).
--   3. Passo 4 — Camada de dados MySQL (mysql2/Drizzle/Prisma) e isolamento
--      por conta (filtro account_id em toda consulta, no lugar do RLS).
--   4. Passo 5 — Storage: pasta local/S3 no lugar dos buckets do Supabase.
--   5. Passo 6 — Reescrever as funções RPC em TypeScript: FEITO em
--      06/12/2026 (ver wacrm/MYSQL-ADAPTATION.md).
--   6. Passo 7 — Depois: realtime (polling), busca semântica (vetor) e
--      o índice UNIQUE parcial de telefone (022).
-- ============================================================================