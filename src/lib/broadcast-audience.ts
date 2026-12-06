import type { DbClient } from '@/lib/db/query-builder';

import { fetchAllInChunks, fetchAllPages } from '@/lib/db/paged-query';
import type { Contact } from '@/types';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export type AudienceType = 'all' | 'tags' | 'custom_field' | 'csv';

export interface CsvAudienceRow {
  phone: string;
  name?: string;
}

export interface AudienceConfig {
  type: AudienceType;
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: CsvAudienceRow[];
  excludeTagIds?: string[];
}

async function withContext<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to fetch ${label}: ${message}`);
  }
}

/**
 * PASSO 4: `contact_tags` e `contact_custom_values` não têm
 * `account_id` — o isolamento é feito na interseção com os contatos
 * da conta (a tabela `contacts` tem `account_id`).
 */
async function intersectWithAccountContacts(
  db: DbClient,
  ids: Set<string>,
  accountId: string,
): Promise<Set<string>> {
  if (ids.size === 0) return new Set();
  // `fetchAllInChunks` mantém cada cláusula IN abaixo do teto (100
  // valores por vez) — a mesma preocupação de tamanho que já existia
  // nas leituras de `contact_tags`.
  const rows = await fetchAllInChunks<{ id: string }, string>(
    [...ids],
    (slice, from, to) =>
      db
        .from<{ id: string }>('contacts')
        .select('id')
        .in('id', slice)
        .eq('account_id', accountId)
        .order('id')
        .range(from, to),
  );
  return new Set(rows.map((row) => row.id));
}

export function fetchTaggedContactIds(
  db: DbClient,
  tagIds: readonly string[],
  accountId: string,
): Promise<Set<string>> {
  return withContext('contact tags', async () => {
    const rows = await fetchAllInChunks<{ contact_id: string }, string>(
      tagIds,
      (slice, from, to) =>
        db
          .from<{ contact_id: string }>('contact_tags')
          .select('contact_id')
          .in('tag_id', slice)
          .order('id')
          .range(from, to),
    );
    return intersectWithAccountContacts(
      db,
      new Set(rows.map((row) => row.contact_id)),
      accountId,
    );
  });
}

export function fetchCustomFieldContactIds(
  db: DbClient,
  filter: CustomFieldFilter,
  accountId: string,
): Promise<Set<string>> {
  return withContext('custom field matches', async () => {
    const { fieldId, operator, value } = filter;
    const rows = await fetchAllPages<{ contact_id: string }>((from, to) => {
      let query = db
        .from<{ contact_id: string }>('contact_custom_values')
        .select('contact_id')
        .eq('custom_field_id', fieldId);
      if (operator === 'is') query = query.eq('value', value);
      else if (operator === 'is_not') query = query.neq('value', value);
      else query = query.ilike('value', `%${value}%`);
      return query.order('id').range(from, to);
    });
    return intersectWithAccountContacts(
      db,
      new Set(rows.map((row) => row.contact_id)),
      accountId,
    );
  });
}

export function fetchContactsByIds(
  db: DbClient,
  ids: readonly string[],
  accountId: string,
): Promise<Contact[]> {
  return withContext('contacts', () =>
    fetchAllInChunks<Contact, string>(ids, (slice, from, to) =>
      db
        .from<Contact>('contacts')
        .select('*')
        .in('id', slice)
        .eq('account_id', accountId)
        .order('id')
        .range(from, to),
    ),
  );
}

export function fetchAllContacts(
  db: DbClient,
  accountId: string,
): Promise<Contact[]> {
  return withContext('contacts', () =>
    fetchAllPages<Contact>((from, to) =>
      db
        .from<Contact>('contacts')
        .select('*')
        .eq('account_id', accountId)
        .order('id')
        .range(from, to),
    ),
  );
}

async function fetchExcludedIds(
  db: DbClient,
  audience: AudienceConfig,
  accountId: string,
): Promise<Set<string>> {
  if (!audience.excludeTagIds || audience.excludeTagIds.length === 0) {
    return new Set();
  }
  return fetchTaggedContactIds(db, audience.excludeTagIds, accountId);
}

function hasCustomFieldFilter(
  audience: AudienceConfig,
): audience is AudienceConfig & { customField: CustomFieldFilter } {
  return Boolean(audience.customField?.fieldId);
}

async function fetchAudienceContactIds(
  db: DbClient,
  audience: AudienceConfig,
  accountId: string,
): Promise<Set<string> | null> {
  if (audience.type === 'tags' && audience.tagIds && audience.tagIds.length > 0) {
    return fetchTaggedContactIds(db, audience.tagIds, accountId);
  }
  if (audience.type === 'custom_field' && hasCustomFieldFilter(audience)) {
    return fetchCustomFieldContactIds(db, audience.customField, accountId);
  }
  return null;
}

export async function resolveAudienceContacts(
  db: DbClient,
  audience: AudienceConfig,
  resolveCsv: (rows: CsvAudienceRow[]) => Promise<Contact[]>,
  accountId: string,
): Promise<Contact[]> {
  const excluded = await fetchExcludedIds(db, audience, accountId);
  const keep = (contact: Contact) => !excluded.has(contact.id);

  if (audience.type === 'all') {
    return (await fetchAllContacts(db, accountId)).filter(keep);
  }
  if (audience.type === 'csv') {
    if (!audience.csvContacts) return [];
    return (await resolveCsv(audience.csvContacts)).filter(keep);
  }

  const ids = await fetchAudienceContactIds(db, audience, accountId);
  if (!ids) return [];
  const wanted = [...ids].filter((id) => !excluded.has(id));
  if (wanted.length === 0) return [];
  return fetchContactsByIds(db, wanted, accountId);
}

export async function countAudience(
  db: DbClient,
  audience: AudienceConfig,
  accountId: string,
): Promise<number | null> {
  if (audience.type === 'csv') {
    return audience.csvContacts && audience.csvContacts.length > 0
      ? audience.csvContacts.length
      : null;
  }

  if (audience.type === 'all') {
    const { count, error } = await db
      .from('contacts')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', accountId);
    if (error) throw new Error(`Failed to count contacts: ${error.message}`);
    const total = count ?? 0;
    const excluded = await fetchExcludedIds(db, audience, accountId);
    return Math.max(0, total - excluded.size);
  }

  if (audience.type === 'custom_field' && !audience.customField?.value) {
    return null;
  }

  const ids = await fetchAudienceContactIds(db, audience, accountId);
  if (!ids) return null;
  const excluded = await fetchExcludedIds(db, audience, accountId);
  let size = 0;
  for (const id of ids) if (!excluded.has(id)) size++;
  return size;
}
