import { db, type DbClient } from '@/lib/db/query-builder';

// PASSO 4 (adaptação MySQL): não há mais service-role do Supabase.
// O "admin" agora é o cliente MySQL direto — sem RLS, quem chama
// filtra por `account_id` (o webhook e os engines sempre fazem
// isso). Mantido o nome `supabaseAdmin` para não churnar os ~40
// chamadores; ele devolve o `DbClient` compartilhado.
export function supabaseAdmin(): DbClient {
  return db;
}
