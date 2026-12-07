# Adaptação wacrm: Supabase/Postgres → MySQL

Registro da migração do fork `devasvalle/wacrm` (Girassol Moda
Infanto-Juvenil) para MySQL, sem Supabase. O schema MySQL traduzido
vive em `mysql/schema.sql`.

## Passo 3 — Login próprio (FEITO em 06/12/2026)

Autenticação sem Supabase e sem Auth.js/NextAuth:

- **Senha:** hash scrypt do Node (`node:crypto`, sem dependência
  nova) em `src/lib/auth/password.ts`, formato
  `scrypt$<salt hex>$<hash hex>`, guardado em `users.password_hash`.
- **Sessão:** tabela `sessions` no MySQL (só o SHA-256 do token);
  cookie httpOnly `wacrm_session` com o token assinado por
  HMAC-SHA256 (`SESSION_SECRET`, WebCrypto — o middleware roda em
  Edge runtime e não pode importar `mysql2` nem consultar o banco).
  Validade de 30 dias, renovada a cada uso. Logout apaga a linha.
- **Middleware** (`src/middleware.ts`): só verifica a assinatura
  HMAC do cookie; as mesmas rotas protegidas e os mesmos redirects
  (`/login` ↔ `/dashboard`, `/join/<token>` com convite).
- **Módulos novos:** `src/lib/db.ts` (pool mysql2/promise +
  `query`/`withTransaction`), `src/lib/session/` (server + client +
  emissão do cookie), `src/lib/auth/{password,sessions,users,
session-cookie,mail}.ts`.
- **Rotas novas:** `POST /api/auth/{login,signup,logout}`,
  `GET /api/auth/me`, `POST /api/auth/{forgot-password,
reset-password,change-password}`.
- **Convites:** `peek` e `redeem` reescritos em SQL, replicando os
  RPCs `peek_invitation` / `redeem_invitation` da migration 019
  (trava `FOR UPDATE`, checagem de dados na conta, mesmos 400/401/
  409). `src/lib/auth/{invitations,roles,peek-result}.ts` não
  mudaram (já eram puros / sem Supabase).
- **Callback:** `/auth/callback` agora só valida o token de reset
  (`?token=...&next=/reset-password`); não há mais PKCE/OTP. O
  token é consumido no `POST /api/auth/reset-password`.
- **Cadastro:** cria usuário + conta pessoal + perfil (`owner`) numa
  transação — o que o trigger `handle_new_user` (migration 017)
  fazia no Postgres.
- **API pública:** `src/lib/api-keys/store.ts` virou SQL;
  `ApiKeyContext.supabase` virou `ApiKeyContext.db` (função de
  query). As rotas `/api/v1` foram convertidas no passo 4 e
  continuam iguais por fora.
- **`AccountContext.supabase` removido** (não existe mais cliente
  de dados no contexto); quem precisar de dados usa `query()` de
  `@/lib/db` com filtro `accountId`.
- **Compatibilidade:** `src/lib/supabase/{server,client}.ts` viraram
  shims que re-exportam `src/lib/session/*` — apagados no passo 4.
- **`package.json`:** removidos `@supabase/supabase-js` e
  `@supabase/ssr`; adicionado `mysql2`.
- **`.env.local.example`:** sem chaves Supabase; documenta
  `DATABASE_URL` ou `MYSQL_*` e `SESSION_SECRET`.
- **Schema** (`mysql/schema.sql`): `users` ganhou
  `password_hash` e `email_confirmed_at`; criadas `sessions` e
  `password_resets` (com ALTERs para banco já existente, no
  comentário do arquivo).
- **Validação:** `npx vitest run` nos arquivos de auth: 165 testes
  passando (17 arquivos). `npx tsc --noEmit`: zero erros nos
  arquivos do passo 3.

### O que ficou quebrado de propósito (passo 4)

Remover os pacotes Supabase quebra a compilação e os testes de
todo o resto do app, que ainda usa `.from()` / `.rpc()` /
`.auth` do Supabase — é o escopo do passo 4 (camada de dados):

- `npx tsc --noEmit`: 338 erros em 134 arquivos não tocados
  (módulo `@supabase/supabase-js` não encontrado; `.from()` /
  `.rpc()` inexistentes no novo cliente de sessão;
  `ctx.supabase` inexistente no novo `AccountContext`).
- `npx vitest run` (suíte completa): 35 testes falhando em 14
  arquivos, todos fora do auth: `src/app/api/v1/contacts/*`,
  `src/app/api/v1/messages/*`, `src/app/api/whatsapp/{config,
send,templates/*}`, `src/lib/{flows,automations,whatsapp}/*`.
  Causa: importam `@supabase/supabase-js` direto, ou simulam
  `@/lib/supabase/server` — mas `getCurrentAccount` agora lê a
  sessão via `@/lib/session/server`, então o mock antigo não
  intercepta mais nada (`cookies()` fora de escopo → 500 em vez
  de 403). O passo 4 reescreve essas rotas e seus testes.

Também pendente de reescrita (usa o cliente Supabase, fora do
escopo do passo 3): `src/hooks/use-auth.tsx` (AuthProvider),
`src/components/settings/{password-form,sessions-card}.tsx`
(troca de senha e lista de sessões), `src/lib/{flows,automations,
ai}/admin-client.ts` e `docs/auth-emails.md` (documenta o fluxo
antigo de e-mails do Supabase).

## Passo 4 — Camada de dados (FEITO em 06/12/2026)

Todas as chamadas `.from()` / `.rpc()` / `.auth` do Supabase
viraram SQL via `mysql2`. Validação final: `npx tsc --noEmit`
**0 erros** (eram 338 em 134 arquivos) e `npx vitest run`
**1760 testes passando, 0 falhando** (eram 35 falhando no início
do passo; 61 no meio do trabalho desta sessão).

- **Query builder** (`src/lib/db/query-builder.ts`): interface
  estilo Supabase sobre o pool de `src/lib/db.ts` — `db.from(tabela)`
  / `db.rpc(nome, params)`, filtros (`eq/neq/gt/gte/lt/lte/like/
  ilike/is/in/not/filter/match/or/contains`, `ilikeAnyOf`),
  `order/limit/range`, `single()/maybeSingle()` (erro `PGRST116`),
  insert/update/delete/upsert (`onConflict`, `ignoreDuplicates`),
  embeds com hint de FK (`assignee:profiles!deals_assigned_to_fkey(*)`
  via `fkHint`), thenable. O `.then()` do builder DEVE manter o
  parâmetro `(value: DbResult<Result>)` — `(value: any)` quebra a
  inferência do `await` nos chamadores.
- **RPCs** (`src/lib/db/rpc.ts`): 19 RPCs reescritos em SQL, mesmas
  validações e códigos da migration original (`42501`, `22023`).
  Sem `auth.uid()` — quem chama passa `_caller: { userId, accountId,
  role }`. `match_ai_knowledge_semantic` devolve
  `SEMANTIC_UNAVAILABLE` (sem coluna de vetor no schema).
- **Isolamento por conta:** MySQL não tem RLS — TODA query filtra
  por `account_id` (ou `user_id`). `getCurrentAccount()` /
  `requireRole(min)` (`src/lib/auth/account.ts`, assíncrono, devolve
  o contexto, lança `UnauthorizedError`/`ForbiddenError`).
- **Rotas internas novas** (`/api/internal/*` e ajustes em
  `/api/broadcasts/*`, `/api/automations/[id]/logs`): catálogo,
  pipelines/deals/estágios, contatos (detalhe, notas, custom-values,
  import, find), presença, inbox (unread-count, recent-messages),
  notificações, auth/profile, settings, custom-fields, tags,
  whatsapp-config, mais `POST /api/auth/change-password`
  (com `current_password` opcional) e `POST /api/auth/logout-all`.
  Componentes cliente convertidos para `fetch()` contra essas rotas
  — o navegador nunca importa o cliente MySQL.
- **API pública `/api/v1` inalterada por fora:** mesmos endpoints,
  formatos de resposta e códigos de erro; por dentro usa o `db` do
  módulo (`ApiKeyContext.db`).
- **Realtime → polling (passo 7):** `use-realtime.ts` virou stub
  (`isConnected` sempre falso); presença a cada 15 s, unread e
  notificações a cada 30 s.
- **Storage = passo 5 (FEITO, ver seção abaixo):** o espelho de
  mídia inbound grava na pasta local e a rota do webhook guarda a
  URL durável `/api/media/...`; upload de avatar no perfil voltou a
  funcionar. Os 3 testes do webhook que afirmavam o comportamento
  provisório (URL proxy) foram atualizados para o novo comportamento.
- **Busca semântica = passo 7:** `ai_knowledge_chunks` sem coluna
  `embedding` nem FULLTEXT.
- **Triggers do Postgres traduzidos no passo 6** (contadores de
  broadcast, `last_inbound_at`/`last_reply_at`, `closed_at`,
  notificação de atribuição): `last_reply_at` é atualizado no
  send path; `last_inbound_at` no RPC
  `bump_conversation_on_inbound`; o restante (contadores,
  `closed_at`, rollback de `last_reply_at`, notificação) está na
  seção do passo 6.
- **Shims apagados:** `src/lib/supabase/` removido (lixeira
  recuperável, expira em 05/01/2027); nenhum import de
  `@/lib/supabase` restante no código. `src/lib/db/query-builder.ts`
  só menciona `@supabase/supabase-js` num comentário. Os testes de
  `whatsapp/config` e `whatsapp/webhook` ainda carregam mocks
  inertes de `@supabase/supabase-js` (o contador
  `serviceRole.lookups` fica em 0; o storage mockado não é usado).
- **Datas:** o app grava UTC (strings ISO); leitura corrige o fuso
  local (`dateToIso`).
- **`.env.local.example`:** nenhuma variável nova no passo 4.

## Passo 5 — Storage local (FEITO em 06/12/2026)

O Supabase Storage saiu: os arquivos vivem numa pasta local do
servidor, sem custo e sem conta externa (decisão do Leandro;
S3 fica para depois, se ele quiser). Validação final:
`npx tsc --noEmit` **0 erros** e `npx vitest run` **1787 testes
passando, 0 falhando** (eram 1760).

- **Pasta local** (`src/lib/storage/local.ts`, server-only):
  `WACRM_UPLOADS_DIR` (padrão `<projeto>/uploads`), com os mesmos
  buckets como pastas (`flow-media`, `chat-media`, `avatars`) e os
  mesmos caminhos por conta (`account-<id>/...`). Cada arquivo
  ganha um `.meta.json` ao lado com o Content-Type real. O limite
  de 16 MB (`MEDIA_MAX_BYTES`) continua o mesmo. Travessia de
  diretório (`..`, `\`, caminho absoluto) é rejeitada antes de
  tocar no disco.
- **URLs** (`src/lib/storage/media-url.ts`, seguro para o cliente):
  `localMediaUrl` / `parseLocalMediaUrl` / `isLocalMediaUrl` para
  a rota autenticada `/api/media/<bucket>/<caminho>`.
- **Rotas novas:** `POST /api/storage/upload` (multipart, resolve
  a conta da sessão, rate-limit 60/min por usuário) e `DELETE`
  na mesma rota (só apaga dentro de `account-<id da sessão>/`);
  `GET /api/media/[...path]` serve o arquivo conferindo a sessão
  e a pasta da conta (403 fora dela, 404 quando não existe),
  `inline` para imagem/áudio/vídeo seguro e `attachment` para o
  resto. `GET /api/whatsapp/media/<id>` (proxy da Meta) continua
  existindo como fallback do webhook.
- **Cliente** (`src/lib/storage/upload-media.ts`): `uploadAccountMedia`
  / `deleteAccountMedia` agora chamam a rota de upload por `fetch`
  — o navegador nunca escreve no disco. `buildMediaPath`,
  `MEDIA_MAX_BYTES` e `MEDIA_MAX_BYTES_BY_KIND` não mudaram, então
  composer, flows (`node-config-form`) e `template-manager`
  continuam iguais por fora.
- **Espelho inbound reativado** (`src/lib/whatsapp/mirror-inbound-media.ts`):
  o webhook baixa a mídia da Meta e grava na pasta local; a
  mensagem guarda a URL durável `/api/media/chat-media/...` (o
  proxy continua sendo o fallback em falha, arquivo grande ou
  opt-out da conta). Redelivery reescreve o mesmo caminho.
- **Avatar reativado** (`src/components/settings/profile-form.tsx`):
  o upload usa o bucket `avatars`; trocar ou remover apaga o
  arquivo antigo (best-effort).
- **Envio outbound:** a Meta não consegue buscar uma URL
  autenticada, então `sendMediaMessage` aceita `mediaId` além de
  `link`, e `resolveMediaForMeta`
  (`src/lib/whatsapp/resolve-media-link.ts`) lê o arquivo local e
  sobe os bytes para a Meta (`uploadMediaToMeta`,
  `POST /{phone-number-id}/media`, multipart) antes de enviar —
  usado por `send-message.ts` (inbox + API pública) e pelo
  `send_media` dos flows. URL externa continua indo como `link`,
  sem upload. O header de template com mídia
  (`template-header-handle.ts`) lê os bytes locais do disco em
  vez de dar `fetch` na URL.
- **Testes:** os 3 testes do webhook que afirmavam a URL proxy
  agora afirmam a URL durável (o módulo de disco é fingido no
  teste do webhook); `mirror-inbound-media.test.ts` reescrito
  para disco real em diretório temporário; testes novos para
  `local.ts`, `media-url.ts`, `resolve-media-link.ts`, `sendMediaMessage`
  com `mediaId` / `uploadMediaToMeta` e envio local em
  `send-message.test.ts` (+27 testes no total).
- **`.env.local.example`:** documenta `WACRM_UPLOADS_DIR`
  (opcional). **`.gitignore`:** `/uploads/` nunca é versionado.
  **`docker-compose.yml`:** volume `./uploads:/app/uploads` para
  os arquivos sobreviverem a rebuilds.
- **i18n:** chaves novas em `LibErrors.upload` (`fileTooLarge`,
  `invalidFile`, `invalidBucket`, `failed`, `deleteFailed`,
  `forbiddenPath`) e `Api.media.notFound`, nos 4 idiomas; a chave
  obsoleta `Settings.profile.avatarUploadUnavailable` foi removida.

### O que ficou pendente (fora do passo 5)

- **Migração de arquivos antigos:** mensagens que já guardam a URL
  proxy da Meta (`/api/whatsapp/media/<id>`) continuam funcionando
  enquanto a Meta retiver a mídia (~30 dias); não há migração
  retroativa — o espelho só cobre o que chega daqui para a frente.
  URLs públicas antigas de bucket (`https://...supabase.co/...`)
  não são servidas por nada: se existirem mensagens com elas, o
  anexo aparece quebrado.
- **Limpeza de órfãos:** não há GC de arquivos que foram enviados
  e depois tiveram a mensagem apagada, nem de uploads que nunca
  viraram envio (só o rascunho cancelado no composer é apagado).
  A pasta cresce com o uso — vale monitorar o disco.
- **Backup:** FEITO no passo 7 — `scripts/backup.sh` copia o MySQL
  e a pasta `uploads/` juntos, com manifesto sha256; `scripts/restore.sh`
  restaura os dois. Ver a seção do passo 7.

## Passo 6 — Funções do Postgres em TypeScript (FEITO em 06/12/2026)

Validação final: `npx tsc --noEmit` **0 erros** e `npx vitest run`
**1817 testes passando, 0 falhando** (eram 1787; +30 novos).

### Reconciliação das listas

A seção "PENDÊNCIAS" de `mysql/schema.sql` lista **57 entradas**,
mas são **40 funções distintas** — as demais são redefinições da
mesma função em migrations posteriores (ex.: `set_member_role`
em 018 e 047, `create_broadcast_with_recipients` em 037/038/041/
049). As "9 funções SECURITY DEFINER" do mapeamento original
eram só as RPCs que o app chamava na época do levantamento
(`set_member_role`, `remove_account_member`,
`transfer_account_ownership`, `peek_invitation`,
`redeem_invitation`, `touch_presence`,
`match_ai_knowledge_fts`, `match_ai_knowledge_semantic`,
`update_ai_knowledge_documents_updated_at`); o passo 4 já tinha
reescrito **19 RPCs** (aquelas 9, menos `peek`/`redeem`, que o
passo 3 já tinha feito em `src/lib/auth/`, menos
`update_ai_knowledge_documents_updated_at`, coberta pelo
`ON UPDATE` do schema — mais 11 funções que o levantamento
inicial não contava). O passo 6 reescreveu o restante com
comportamento vivo; o quadro abaixo cobre as 40.

| Função Postgres | Situação | Onde vive agora |
|---|---|---|
| `set_member_role`, `remove_account_member`, `transfer_account_ownership`, `touch_presence`, `filter_contacts_by_tags`, `claim_ai_reply_slot`, `match_ai_knowledge_fts`, `increment_automation_execution_count`, `increment_flow_execution_count`, `record_webhook_failure`, `bump_conversation_on_inbound`, `create_broadcast_with_recipients`, `acquire_broadcast_delivery_lease`, `renew_broadcast_delivery_lease`, `broadcast_delivery_in_flight`, `replace_flow_graph`, `list_timed_out_flow_runs`, `dashboard_overview` | Reescritas no passo 4 | `src/lib/db/rpc.ts` (`db.rpc`) |
| `peek_invitation`, `redeem_invitation` | Reescritas no passo 3 | `src/lib/auth/` (invitations) |
| `handle_new_user` | Reescrita no passo 3 | cadastro cria usuário + conta + perfil numa transação |
| `_bcast_cols_for_status`, `_bcast_bump`, `broadcast_recipient_aggregate_trigger` | Reescritas no passo 6 | `src/lib/db/broadcast-counts.ts` (`broadcastCountColumns`, `bumpBroadcastCounts`, RPC `bump_broadcast_counts`) |
| `recompute_broadcast_counts` | Reescrita no passo 6 | `src/lib/db/broadcast-counts.ts` (`recomputeBroadcastCounts`, RPC de mesmo nome) |
| `notify_conversation_assigned` | Reescrita no passo 6 | `src/lib/notifications/assigned.ts`, chamada no `PATCH /api/internal/inbox/conversations/[id]` |
| `enforce_conversation_assignee_membership` | Reescrita no passo 6 | validação + coerção no mesmo PATCH (não-membro mantém o antigo se ele era membro, senão NULL — igual ao trigger) |
| `track_conversation_message_times` | Reescrita no passo 6 (fecha o que o passo 4 começou) | `last_reply_at` no send path e `last_inbound_at` no RPC `bump_conversation_on_inbound` (passo 4); rollback de `last_reply_at` quando a resposta falha em `src/lib/whatsapp/message-status-sync.ts` (passo 6) |
| `stamp_conversation_closed_at`, `stamp_deal_closed_at` | Reescritas no passo 6 | `src/lib/db/closed-at.ts`, aplicado no PATCH de conversa, no PATCH de deal, no `close_conversation` das automações e na reabertura (`reopen.ts` limpa o carimbo) |
| `replace_flow_nodes` | Reescrita no passo 6 | `src/lib/db/rpc.ts`, mesmo miolo de `replace_flow_graph` (052 → 058 só somou o `p_flow`) |
| `merge_duplicate_contacts`, `merge_duplicate_conversations` | Reescritas no passo 6 | `src/lib/db/merge-duplicates.ts` (RPCs de mesmo nome; manutenção, sem chamador no app) |
| `update_updated_at_column`, `update_ai_configs_updated_at`, `update_ai_knowledge_documents_updated_at` | Cobertas pelo schema | `ON UPDATE CURRENT_TIMESTAMP(6)` nas colunas `updated_at` |
| `is_account_member` | Espelhada em TS | `src/lib/auth/roles.ts` (`roleRank`/`hasMinRole` — o comentário manda manter em lockstep com o CASE do SQL) |
| `enforce_profile_privilege_columns`, `enforce_account_identity_columns` | Vácuas no MySQL | Travavam escrita direta via PostgREST (`authenticated`); aqui não há PostgREST — nenhuma rota atualiza `profiles.account_role`/`account_id` nem `accounts.owner_user_id`/`id`/`created_at` fora das RPCs de membros/convite |
| `match_ai_knowledge_semantic` | Fica para o passo 7 | `SEMANTIC_UNAVAILABLE` (sem coluna de vetor no schema) |

### O que estava quebrado e o passo 6 consertou

Sem os triggers, quatro comportamentos estavam silenciosamente
mortos desde o passo 4 — nada errava, só ficava zerado:

- **Contadores de broadcast sempre em 0:** `sent/delivered/read/
  replied/failed_count` nunca avançavam (só o trigger os
  mantinha). Agora cada escritor de `broadcast_recipients.status`
  ajusta os contadores: envio (`deliverBroadcast`), resume
  (sem telefone → `failed`), webhook de status e resposta ao
  broadcast. O ajuste lê o status antigo antes do UPDATE
  guardado e soma ±1 por coluna, no mesmo modelo do trigger.
- **`closed_at` nunca carimbado:** os KPIs `resolved` e
  `dealsWon` do dashboard filtram por `closed_at`, então
  ficavam sempre em 0. Agora fechar carimba, reabrir limpa e
  trocar de final (`won` → `lost`) recarimba.
- **Nenhuma notificação de atribuição:** a página de
  notificações nunca recebia `conversation_assigned`.
- **`last_reply_at` não voltava** quando a resposta do agente
  falhava (a falha contava como resposta no cálculo de tempo
  de primeira resposta).

### Notas de implementação

- **Bump de broadcast:** o ajuste precisa do status antigo
  (o `OLD` do trigger). Cada escritor o lê antes do UPDATE
  guardado; se outro webhook avançar a linha no meio, o UPDATE
  não casa nada e nenhum ajuste é feito. Corrida residual de
  leitura→escrita pode divergir um contador em ±1 — o
  `recompute_broadcast_counts` existe como rede de segurança,
  igual ao original. O resume agrupa milhares de linhas por
  status antigo e ajusta com `p_times` (uma chamada por grupo).
- **`.rpc(` no código é o dispatcher local MySQL** (`db.rpc` →
  `callRpc` em `src/lib/db/rpc.ts`); o pacote
  `@supabase/supabase-js` foi removido nos passos 3/4 e não há
  mais chamada SQL direta a função Postgres. Os nomes
  `supabaseAdmin` / `createClient` são aliases locais do
  cliente MySQL, mantidos para não churnar os chamadores.
- **Notificação:** título e corpo mantêm o texto original em
  inglês (`New conversation assigned`, `... assigned you a
  conversation with ...`), igual ao que o trigger gravava;
  best-effort, nunca trava a atribuição.
- **Testes novos (+30):** `broadcast-counts.test.ts` (colunas e
  deltas por transição), `closed-at.test.ts` (fechar/reabrir/
  trocar de final), `notifications/assigned.test.ts`
  (auto-atribuição, não-membro, falha no insert),
  `deliverBroadcast` em `broadcast-core.test.ts` (sobe
  `sent_count`/`failed_count`), `message-status-sync.test.ts`
  (rollback de `last_reply_at`).

### O que ficou pendente (fora do passo 6)

Nada — os dois itens deferidos foram feitos no passo 7:

- **Busca semântica:** `match_ai_knowledge_semantic` implementado
  (embedding JSON + cosseno em TypeScript).
- **Índice UNIQUE parcial de telefone:** equivalente implementado
  com coluna gerada + índice único (`phone_normalized_unique`).

## Passo 7 — Itens deferidos (FEITO em 07/12/2026)

Autorizado pelo Leandro em 07/12/2026. Validação final:
`npx tsc --noEmit` **0 erros** e `npx vitest run` **1847 testes
passando, 0 falhando** (eram 1821; +26 novos). Scripts de backup
validados com `bash -n` e dry-runs (o restore aborta quando o
hash do manifesto diverge).

### 1. Busca semântica por vetor

O MySQL 8 não tem coluna de vetor nem índice de similaridade
(pgvector é só Postgres). A alternativa implementada:

- **Coluna:** `ai_knowledge_chunks.embedding` virou `JSON`
  (1536 dimensões do `text-embedding-3-small`). O que o Postgres
  guardava como `vector(1536)` o MySQL guarda como JSON — o
  query builder já faz `JSON.stringify` de arrays, então o
  `INSERT` não mudou.
- **Busca:** `matchAiKnowledgeSemantic` (`src/lib/db/rpc.ts`)
  carrega os chunks da conta que têm embedding e ordena por
  similaridade de cosseno em TypeScript
  (`src/lib/ai/similarity.ts`: `parseVector`,
  `cosineSimilarity`, `topKByCosineSimilarity`). `distance` é
  `1 - similaridade`, igual ao `<=>` do pgvector (0 = idêntico).
  Chunks sem embedding ficam fora — o chamador
  (`retrieveKnowledge`) completa com o FTS.
- **Custo:** scan por conta sem índice vetorial. Aceitável porque
  a base de conhecimento de uma loja tem poucos chunks (dezenas
  a centenas); se um dia tiver milhares, a saída é trocar o
  banco por um com vetor (MySQL HeatWave, ou um serviço de
  embeddings) — não dá para indexar vetor no MySQL 8 puro.
- **Correção no schema:** a linha 1010 tinha sintaxe de índice
  pgvector (`CREATE INDEX ... (embedding vector_cosine_ops)`),
  inválida em MySQL desde o passo 2 — substituída por um
  comentário explicando que não há índice vetorial.
- **Testes:** `src/lib/ai/similarity.test.ts` (12) e
  `src/lib/db/semantic.test.ts` (4), com o banco simulado.

### 2. Índice único parcial de telefone por conta

O MySQL não tem índice parcial (`WHERE ...`), mas o efeito é o
mesmo com coluna gerada:

- **Schema:** `contacts` ganhou `phone_normalized_unique
  VARCHAR(32) GENERATED ALWAYS AS (NULLIF(phone_normalized, ''))
  STORED` + `CREATE UNIQUE INDEX idx_contacts_account_phone_unique
  (account_id, phone_normalized_unique)`. Telefone vazio vira
  NULL — e NULL não entra no índice único — então contatos sem
  telefone continuam podendo se repetir, exatamente como o
  `WHERE phone_normalized <> ''` do Postgres (índice 022).
- **Sem mudança de código:** `findOrCreateContact` e o webhook já
  tratam `ER_DUP_ENTRY` como duplicata (`isUniqueViolation`,
  `src/lib/contacts/dedupe.ts`); a rota `POST /api/internal/contacts`
  já devolve 409. O índice vira trava no banco sem tocar nas rotas.
- **Bancos já existentes:** os blocos `ALTER TABLE` estão
  documentados nos comentários do schema.
- **Não validado contra MySQL real:** não há MySQL nem Docker
  nesta VM — conferir o índice na primeira subida contra o banco
  real (`SHOW CREATE TABLE contacts`).

### 3. Realtime definitivo (SSE)

O Realtime do Supabase não existe no MySQL; o passo 4 deixou um
stub e as telas recarregavam por fetch. A solução definitiva é
**Server-Sent Events**, no mesmo formato de evento que o
Supabase entregava (`{ eventType, new, old }`):

- **Hub:** `src/lib/realtime/hub.ts` — pub/sub em memória por
  `accountId` (`subscribeRealtime`, `publishRealtime`,
  `publishRealtimeMessage`, `publishRealtimeConversation`).
  Publicar nunca trava quem escreve: erro de um assinante só o
  remove da lista.
- **Stream:** `GET /api/realtime/stream`
  (`src/app/api/realtime/stream/route.ts`, `dynamic =
  'force-dynamic'`) — autentica pela sessão, como as demais rotas
  internas, e entrega `data: {...}\n\n` com heartbeat de 25 s
  para proxies não derrubarem a conexão ociosa.
- **Hook:** `src/hooks/use-realtime.ts` reescrito com
  `EventSource`, mesma interface de antes (`isConnected`,
  `unsubscribe`, `onMessageEvent`/`onConversationEvent`) —
  inbox e dashboard não mudam. `channelName` ficou só por
  compatibilidade. EventSource reconecta sozinho; cada
  reconexão dispara o resync que as telas já faziam quando
  `isConnected` voltava a true.
- **Quem publica:** webhook inbound (mensagem INSERT + conversa
  UPDATE com a linha recarregada), webhook de status (mensagem
  UPDATE por mensagem avançada), `send-message.ts` (mensagem
  INSERT após o insert) e PATCH de conversa (conversa UPDATE).
- **Limite conhecido:** o hub é em memória e por instância — o
  deploy é um container único, então está certo; multi-instância
  precisaria de um barramento externo (ex.: Redis), fora do escopo.
- **Testes:** `src/lib/realtime/events.test.ts` (3),
  `src/lib/realtime/hub.test.ts` (4) e
  `src/app/api/realtime/stream/route.test.ts` (3, com leitura
  direta do stream). O padrão do stream segue o guia de
  streaming do Next.js em
  `node_modules/next/dist/docs/01-app/02-guides/streaming.md`
  (chunks codificados com `TextEncoder`).

### 4. Backup do banco + uploads

- **Scripts:** `scripts/backup.sh` e `scripts/restore.sh`
  (npm: `backup`, `backup:dry-run`, `backup:restore`).
- **O que copia:** `mysqldump --single-transaction --routines
  --triggers` do banco inteiro → `mysql.sql`; tar.gz da pasta
  de uploads (`WACRM_UPLOADS_DIR`, padrão `<projeto>/uploads`)
  → `uploads.tar.gz`; `manifest.json` com data, arquivos,
  tamanhos e sha256 de cada artefato.
- **Onde e quando:** `$BACKUP_DIR/wacrm-AAAAMMDD-HHMMSS`
  (padrão `<projeto>/backups`; no Docker, montar volume);
  retenção `$BACKUP_RETENTION_DAYS` (padrão 30). Agendar no
  cron do servidor (ex.: todo dia às 03h) — o backup é online,
  não precisa parar o app nem o banco.
- **Restore:** verifica o sha256 contra o manifesto e aborta
  se divergir; pede confirmação (a não ser com `--yes`);
  sobrescreve as tabelas do dump e move a pasta de uploads
  atual para `uploads.bak-<data>` antes de extrair. Reiniciar
  o app depois (`docker compose restart app`).
- **Variáveis** (`.env.local`, ver `.env.local.example`):
  `BACKUP_DIR` e `BACKUP_RETENTION_DAYS`. A senha do MySQL
  nunca aparece nos logs nem na linha de comando (vai por
  `MYSQL_PWD`).

## Decisões pendentes

### Provedor de e-mail para reset de senha e convites — DECIDIDO (06/12/2026)

**Gmail via SMTP, remetente leandevas@gmail.com** (decisão do
Leandro). Implementado em `src/lib/auth/mail.ts` com `nodemailer`
(`smtp.gmail.com`, porta 465, SSL), credenciais só por variáveis
de ambiente — nenhuma senha em código, exemplo ou commit.

- **Variáveis** (`.env.local`, ver `.env.local.example`):
  `SMTP_USER=leandevas@gmail.com` e
  `SMTP_APP_PASSWORD=<senha de app>`.
- **Senha de app:** o Leandro criou a senha de app no Google em
  06/12/2026 e ela fica com ele — ele mesmo preenche
  `SMTP_APP_PASSWORD` no `.env.local` quando for rodar. Como
  criar outra, se precisar: Conta Google → Segurança → ativar a
  verificação em duas etapas → "Senhas de app" → criar uma para o
  wacrm (16 caracteres, colar sem espaços). Nunca usar a senha
  normal do Gmail; se a senha de app vazar, revogar em "Senhas
  de app" e gerar outra.
- **Fluxos ligados:** `POST /api/auth/forgot-password` envia o
  link de reset; `POST /api/account/invitations` aceita um
  `email` opcional e envia o convite (devolve `emailSent` na
  resposta; o diálogo "Convidar um colega" ganhou o campo de
  e-mail opcional). O link continua na resposta do convite para
  copiar/compartilhar no WhatsApp.
- **Falha não quebra o login:** se o envio falhar (senha errada,
  rede, limite do Gmail de ~500 e-mails/dia), o erro é registrado
  e o link volta para o log do servidor; sem SMTP configurado, o
  link vai direto para o log, como antes.
- **Validação:** `npx tsc --noEmit` 0 erros; `npx vitest run`
  1821 testes passando, 0 falhando (inclui 4 novos em
  `src/lib/auth/mail.test.ts`, com o SMTP simulado).
- **Como testar com a senha de app:** preencher `SMTP_USER` e
  `SMTP_APP_PASSWORD` no `.env.local`, rodar `npm run dev` e
  pedir o reset em `/login` ("esqueci a senha") com um e-mail
  cadastrado — o link chega na caixa de entrada do
  leandevas@gmail.com como remetente. Para o convite: em
  Configurações → Membros → "Convidar um colega", preencher o
  e-mail do convidado.
- **Pendente, não bloqueia:** voltar a exigir confirmação de
  e-mail no cadastro — hoje o cadastro já nasce com
  `email_confirmed_at` preenchido (`createUserWithPersonalAccount`,
  `src/lib/auth/users.ts`). Quando quiser, ligar a confirmação
  usando o mesmo `sendAuthLink`.
