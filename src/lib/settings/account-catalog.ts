import { db, type DbClient } from '@/lib/db/query-builder';
import { fetchAllPages } from '@/lib/db/paged-query';
import type { MessageTemplate, Tag } from '@/types';

export function fetchAccountTemplates(
  db: DbClient,
  accountId: string,
): Promise<MessageTemplate[]> {
  return fetchAllPages<MessageTemplate>((from, to) =>
    db
      .from<MessageTemplate>('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to),
  );
}

export function fetchAccountTags(
  db: DbClient,
  accountId: string,
): Promise<Tag[]> {
  return fetchAllPages<Tag>((from, to) =>
    db
      .from<Tag>('tags')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: true })
      .order('id')
      .range(from, to),
  );
}
