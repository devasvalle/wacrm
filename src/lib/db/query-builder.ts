// ============================================================
// Query builder MySQL com interface estilo Supabase.
//
// PASSO 4 da adaptação MySQL: o resto do app foi escrito contra
// uma interface fluente estilo PostgREST — `.from(tabela).select(...)
// .eq(...).order(...).single()` devolvendo `{ data, error }`.
// Reescrever cada uma das ~500 chamadas para SQL manual seria
// inviável e propenso a erro; em vez disso este módulo traduz a
// mesma interface fluente para SQL parametrizado real (mysql2),
// executado pelo pool de `@/lib/db`.
//
// O que é garantido aqui:
//
//   - Toda query usa prepared statements (`?` + params): nenhum
//     valor vindo do código é interpolado no SQL.
//   - Nomes de tabela/coluna são validados (`[A-Za-z0-9_]+`) e
//     citados com backticks — nunca vêm de entrada do usuário.
//   - `DATETIME` volta como string ISO (como o Supabase devolvia
//     `timestamptz`), para o código existente continuar tratando
//     `created_at` como string.
//   - JSON (objeto/array) é serializado na escrita; colunas JSON do
//     MySQL já voltam desserializadas pelo mysql2.
//   - `.single()` / `.maybeSingle()` reproduzem o erro `PGRST116`
//     do PostgREST para 0 ou 2+ linhas.
//   - `insert().select()` / `update().select()` / `delete().select()`
//     devolvem as linhas afetadas (o id é gerado no cliente quando
//     a tabela tem coluna `id` CHAR(36), porque o `DEFAULT (UUID())`
//     do banco não é visível depois do INSERT).
//   - Relações embutidas no `select` (`contact:contacts(*)`,
//     `*, contact_tags(tags(*))`, `broadcasts!inner(account_id)`)
//     são resolvidas com queries adicionais em lote (um `IN` por
//     relação), sem duplicar as linhas-base.
//
// O que NÃO faz: RLS. O isolamento por conta continua sendo
// responsabilidade de quem chama — toda query deve filtrar por
// `account_id` (ou `user_id`), como já fazia com o cliente
// Supabase. Este builder não adiciona filtro implícito.
//
// Uso:
//
//   import { db } from '@/lib/db/query-builder'
//   const { data, error } = await db
//     .from('contacts')
//     .select('id, name')
//     .eq('account_id', accountId)
//     .order('created_at', { ascending: false })
//     .limit(25)
//
// Para RPCs (antigas funções Postgres), ver `src/lib/db/rpc.ts` —
// `db.rpc('nome', params)` despacha para a implementação em SQL.
// ============================================================

import { randomUUID } from 'node:crypto';

import { getPool } from '@/lib/db';
import { callRpc } from './rpc';

export interface DbError {
  message: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

export interface DbResult<T = unknown> {
  data: T | null;
  error: DbError | null;
  count?: number | null;
}

export interface SelectOptions {
  count?: 'exact' | 'planned' | 'estimated';
  head?: boolean;
}

export interface UpsertOptions {
  onConflict?: string;
  ignoreDuplicates?: boolean;
}

type Operator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'like'
  | 'ilike'
  | 'is'
  | 'in';

const IDENT_RE = /^[A-Za-z0-9_]+$/;

function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name)) {
    throw new Error(`[db] nome inválido: ${JSON.stringify(name)}`);
  }
  return `\`${name}\``;
}

function singular(name: string): string {
  return name.endsWith('s') ? name.slice(0, -1) : name;
}

/** Formata um valor JS para parâmetro MySQL. */
export function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return formatMysqlDatetime(value);
  if (typeof value === 'string') {
    // ISO-8601 com `Z`/offset → literal DATETIME do MySQL, para
    // comparações com colunas DATETIME(6) funcionarem.
    const m =
      /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
        value,
      );
    if (m) {
      return `${m[1]} ${m[2]}${m[3] ? m[3].slice(0, 4) : ''}`;
    }
    return value;
  }
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

function formatMysqlDatetime(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}` +
    `.${pad(d.getUTCMilliseconds(), 3)}`
  );
}

/** DATETIME lido pelo mysql2 como Date local → ISO em UTC.
 * O mysql2 interpreta DATETIME no fuso local do processo; o app
 * grava UTC (strings ISO), então desfazemos o deslocamento para
 * o valor lido ser o mesmo que foi gravado. Com TZ=UTC é no-op. */
export function dateToIso(d: Date): string {
  return new Date(
    d.getTime() - d.getTimezoneOffset() * 60000,
  ).toISOString();
}

/** DATETIME do mysql2 volta como Date — devolve ISO como o Supabase. */
function toPlainRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const v = row[key];
      if (v instanceof Date) row[key] = dateToIso(v);
    }
  }
  return rows;
}

// ------------------------------------------------------------
// Introspecção de colunas (cache) — decide se a tabela tem `id`
// e de que lado está a FK de cada relação embutida.
// ------------------------------------------------------------

const columnsCache = new Map<string, Set<string>>();

export async function getTableColumns(table: string): Promise<Set<string>> {
  const cached = columnsCache.get(table);
  if (cached) return cached;
  const pool = getPool();
  const [rows] = await pool.execute(
    'SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [table],
  );
  const cols = new Set(
    (rows as { name: string }[]).map((r) => r.name),
  );
  columnsCache.set(table, cols);
  return cols;
}

// ------------------------------------------------------------
// Parse do `select` (colunas + relações embutidas)
// ------------------------------------------------------------

interface EmbedSpec {
  alias: string;
  table: string;
  cols: string;
  inner: boolean;
  /** Hint `!nome_da_fk` (sem o sufixo `_fkey`), quando informado. */
  fkHint?: string;
  nested: EmbedSpec[];
}

interface ParsedSelect {
  baseCols: string[]; // '*' ou lista de colunas da tabela-base
  star: boolean;
  embeds: EmbedSpec[];
}

/** Divide por vírgulas de nível superior (respeita parênteses). */
function splitTopLevel(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of input) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseEmbed(part: string): EmbedSpec | null {
  // alias:tabela(colunas) | tabela(colunas) | tabela!inner(colunas)
  // | alias:tabela!nome_da_fk(colunas) — o hint `!fk` diz qual coluna
  // da tabela-base liga as duas (ex.: `assignee:profiles!deals_assigned_to_fkey(*)`
  // usa `deals.assigned_to`, não `assignee_id`).
  const m =
    /^(?:([A-Za-z0-9_]+):)?([A-Za-z0-9_]+)(!(?:inner|[A-Za-z0-9_]+))?\((.*)\)$/.exec(
      part,
    );
  if (!m) return null;
  const [, alias, table, bang, innerSpec] = m;
  const inner = bang === '!inner';
  const fkHint =
    bang && !inner ? bang.slice(1).replace(/_fkey$/, '') : undefined;
  const nested: EmbedSpec[] = [];
  const cols: string[] = [];
  for (const sub of splitTopLevel(innerSpec)) {
    const nestedEmbed = parseEmbed(sub);
    if (nestedEmbed) nested.push(nestedEmbed);
    else cols.push(sub);
  }
  return {
    alias: alias ?? table,
    table,
    cols: cols.join(', ') || '*',
    inner,
    fkHint,
    nested,
  };
}

function parseSelect(spec: string): ParsedSelect {
  const baseCols: string[] = [];
  const embeds: EmbedSpec[] = [];
  let star = false;
  for (const part of splitTopLevel(spec)) {
    if (part === '*') {
      star = true;
      continue;
    }
    const embed = parseEmbed(part);
    if (embed) embeds.push(embed);
    else baseCols.push(part);
  }
  return { baseCols, star, embeds };
}

// ------------------------------------------------------------
// Parse do `.or()` / `.and()` estilo PostgREST
// ------------------------------------------------------------

type FilterFn = (params: unknown[]) => string;

function parseOrExpression(expr: string): FilterFn {
  const terms = splitTopLevel(expr);
  const fns = terms.map((term) => {
    const trimmed = term.trim();
    if (trimmed.startsWith('and(') && trimmed.endsWith(')')) {
      const inner = parseAndExpression(trimmed.slice(4, -1));
      return inner;
    }
    return parseOrTerm(trimmed);
  });
  return (params: unknown[]) =>
    `(${fns.map((f) => f(params)).join(' OR ')})`;
}

function parseAndExpression(expr: string): FilterFn {
  const terms = splitTopLevel(expr);
  const fns = terms.map((term) => parseOrTerm(term.trim()));
  return (params: unknown[]) =>
    `(${fns.map((f) => f(params)).join(' AND ')})`;
}

function parseOrTerm(term: string): FilterFn {
  // col.op.valor | col.in.(a,b) — o valor é tudo depois do 2º ponto.
  const firstDot = term.indexOf('.');
  const secondDot = term.indexOf('.', firstDot + 1);
  if (firstDot === -1 || secondDot === -1) {
    throw new Error(`[db] expressão .or() inválida: ${term}`);
  }
  const col = term.slice(0, firstDot);
  const op = term.slice(firstDot + 1, secondDot);
  let rawValue = term.slice(secondDot + 1);
  if (op === 'in' && rawValue.startsWith('(') && rawValue.endsWith(')')) {
    const values = splitTopLevel(rawValue.slice(1, -1)).map((v) =>
      coerceOrValue(v),
    );
    return (params: unknown[]) => {
      if (values.length === 0) return 'FALSE';
      params.push(...values.map(normalizeParam));
      return `${quoteIdent(col)} IN (${values.map(() => '?').join(', ')})`;
    };
  }
  const value = coerceOrValue(rawValue);
  return (params: unknown[]) =>
    operatorSql(col, op as Operator, value, params);
}

function coerceOrValue(raw: string): unknown {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function operatorSql(
  col: string,
  op: string,
  value: unknown,
  params: unknown[],
): string {
  const c = quoteIdent(col);
  switch (op) {
    case 'eq':
      if (value === null) return `${c} IS NULL`;
      params.push(normalizeParam(value));
      return `${c} = ?`;
    case 'neq':
      if (value === null) return `${c} IS NOT NULL`;
      params.push(normalizeParam(value));
      return `${c} <> ?`;
    case 'gt':
      params.push(normalizeParam(value));
      return `${c} > ?`;
    case 'gte':
      params.push(normalizeParam(value));
      return `${c} >= ?`;
    case 'lt':
      params.push(normalizeParam(value));
      return `${c} < ?`;
    case 'lte':
      params.push(normalizeParam(value));
      return `${c} <= ?`;
    case 'like':
      params.push(normalizeParam(value));
      return `${c} LIKE ?`;
    case 'ilike':
      params.push(normalizeParam(value));
      return `LOWER(${c}) LIKE LOWER(?)`;
    case 'is':
      if (value === null) return `${c} IS NULL`;
      if (value === true) return `${c} = 1`;
      if (value === false) return `${c} = 0`;
      params.push(normalizeParam(value));
      return `${c} = ?`;
    case 'in': {
      const values = Array.isArray(value) ? value : [value];
      if (values.length === 0) return 'FALSE';
      params.push(...values.map(normalizeParam));
      return `${c} IN (${values.map(() => '?').join(', ')})`;
    }
    default:
      throw new Error(`[db] operador não suportado: ${op}`);
  }
}

// ------------------------------------------------------------
// Builder
// ------------------------------------------------------------

type Operation = 'select' | 'insert' | 'update' | 'delete' | 'upsert';

export class QueryBuilder<Row = Record<string, any>, Result = Row[]> {
  private table: string;
  private operation: Operation = 'select';
  private selectSpec = '*';
  private selectOptions: SelectOptions = {};
  private values: Record<string, unknown>[] = [];
  private upsertOptions: UpsertOptions = {};
  private filters: FilterFn[] = [];
  private orders: { col: string; ascending: boolean }[] = [];
  private limitVal: number | null = null;
  private offsetVal = 0;
  private returning: string | null = null;
  private singleRow = false;
  private maybeSingleRow = false;

  constructor(table: string) {
    if (!IDENT_RE.test(table)) {
      throw new Error(`[db] tabela inválida: ${JSON.stringify(table)}`);
    }
    this.table = table;
  }

  // ---- verbos ----

  select(
    columns = '*',
    options: SelectOptions = {},
  ): this {
    this.selectSpec = columns;
    this.selectOptions = options;
    if (this.operation === 'insert' || this.operation === 'update' || this.operation === 'delete' || this.operation === 'upsert') {
      this.returning = columns;
    } else {
      this.operation = 'select';
    }
    return this;
  }

  insert(
    values: Record<string, any> | Record<string, any>[],
  ): this {
    this.operation = 'insert';
    this.values = Array.isArray(values) ? values : [values];
    return this;
  }

  update(values: Record<string, unknown>): this {
    this.operation = 'update';
    this.values = [values];
    return this;
  }

  delete(options: SelectOptions = {}): this {
    this.operation = 'delete';
    this.selectOptions = options;
    return this;
  }

  upsert(
    values: Record<string, any> | Record<string, any>[],
    options: UpsertOptions = {},
  ): this {
    this.operation = 'upsert';
    this.values = Array.isArray(values) ? values : [values];
    this.upsertOptions = options;
    return this;
  }

  // ---- filtros ----

  private addFilter(fn: FilterFn): this {
    this.filters.push(fn);
    return this;
  }

  eq(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'eq', value, p));
  }

  neq(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'neq', value, p));
  }

  gt(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'gt', value, p));
  }

  gte(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'gte', value, p));
  }

  lt(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'lt', value, p));
  }

  lte(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'lte', value, p));
  }

  like(col: string, pattern: string): this {
    return this.addFilter((p) => operatorSql(col, 'like', pattern, p));
  }

  ilike(col: string, pattern: string): this {
    return this.addFilter((p) => operatorSql(col, 'ilike', pattern, p));
  }

  /** `col ILIKE p1 OR col ILIKE p2 OR ...` (nomes de tag, ex.). */
  ilikeAnyOf(col: string, patterns: string[]): this {
    return this.addFilter((params) => {
      if (patterns.length === 0) return 'FALSE';
      const sqls: string[] = [];
      for (const pattern of patterns) {
        params.push(normalizeParam(pattern));
        sqls.push(`LOWER(${quoteIdent(col)}) LIKE LOWER(?)`);
      }
      return `(${sqls.join(' OR ')})`;
    });
  }

  is(col: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, 'is', value, p));
  }

  in(col: string, values: unknown[]): this {
    return this.addFilter((p) => operatorSql(col, 'in', values, p));
  }

  not(col: string, op: string, value: unknown): this {
    return this.addFilter((params) => {
      if (op === 'is' && value === null) {
        return `${quoteIdent(col)} IS NOT NULL`;
      }
      return `NOT (${operatorSql(col, op as Operator, value, params)})`;
    });
  }

  filter(col: string, op: string, value: unknown): this {
    return this.addFilter((p) => operatorSql(col, op as Operator, value, p));
  }

  match(values: Record<string, unknown>): this {
    for (const [col, value] of Object.entries(values)) this.eq(col, value);
    return this;
  }

  or(expr: string): this {
    const fn = parseOrExpression(expr);
    return this.addFilter(fn);
  }

  contains(col: string, value: unknown): this {
    return this.addFilter((params) => {
      params.push(
        JSON.stringify(Array.isArray(value) ? value : [value]),
      );
      return `JSON_CONTAINS(${quoteIdent(col)}, ?)`;
    });
  }

  // ---- ordenação / paginação ----

  order(
    col: string,
    options: { ascending?: boolean } = {},
  ): this {
    this.orders.push({ col, ascending: options.ascending !== false });
    return this;
  }

  limit(n: number): this {
    this.limitVal = n;
    return this;
  }

  range(from: number, to: number): this {
    this.offsetVal = from;
    this.limitVal = to - from + 1;
    return this;
  }

  // ---- cardinalidade ----

  single(): QueryBuilder<Row, Row> {
    this.singleRow = true;
    return this as unknown as QueryBuilder<Row, Row>;
  }

  maybeSingle(): QueryBuilder<Row, Row> {
    this.maybeSingleRow = true;
    return this as unknown as QueryBuilder<Row, Row>;
  }

  // ---- execução (thenable, como o cliente Supabase) ----

  then<TResult1 = DbResult<Result>, TResult2 = never>(
    onfulfilled?:
      | ((value: DbResult<Result>) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): PromiseLike<DbResult<Result> | TResult> {
    return this.execute().catch(onrejected);
  }

  async execute(): Promise<DbResult<Result>> {
    try {
      switch (this.operation) {
        case 'select':
          return await this.runSelect();
        case 'insert':
          return await this.runInsert(false);
        case 'upsert':
          return await this.runInsert(true);
        case 'update':
          return await this.runUpdate();
        case 'delete':
          return await this.runDelete();
      }
    } catch (err) {
      return { data: null, error: toDbError(err) };
    }
  }

  // ---- internos ----

  private buildWhere(): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    if (this.filters.length === 0) return { sql: '', params };
    const parts = this.filters.map((f) => f(params));
    return { sql: `WHERE ${parts.join(' AND ')}`, params };
  }

  private buildOrderBy(): string {
    if (this.orders.length === 0) return '';
    return (
      'ORDER BY ' +
      this.orders
        .map(
          (o) =>
            `${quoteIdent(o.col)} ${o.ascending ? 'ASC' : 'DESC'}`,
        )
        .join(', ')
    );
  }

  private buildLimit(): { sql: string; params: unknown[] } {
    if (this.limitVal === null) return { sql: '', params: [] };
    if (this.offsetVal > 0) {
      return { sql: 'LIMIT ? OFFSET ?', params: [this.limitVal, this.offsetVal] };
    }
    return { sql: 'LIMIT ?', params: [this.limitVal] };
  }

  private async runSelect(): Promise<DbResult<Result>> {
    const pool = getPool();
    const parsed = parseSelect(this.selectSpec);
    const { sql: whereSql, params: whereParams } = this.buildWhere();

    // count exato sem linhas (head: true) — usado como "existe?".
    if (this.selectOptions.head && this.selectOptions.count === 'exact') {
      const [rows] = await pool.execute(
        `SELECT COUNT(*) AS n FROM ${quoteIdent(this.table)} ${whereSql}`,
        whereParams as never[],
      );
      const n = Number((rows as { n: unknown }[])[0]?.n ?? 0);
      return { data: null, error: null, count: n };
    }

    let count: number | null = null;
    if (this.selectOptions.count === 'exact') {
      const [rows] = await pool.execute(
        `SELECT COUNT(*) AS n FROM ${quoteIdent(this.table)} ${whereSql}`,
        whereParams as never[],
      );
      count = Number((rows as { n: unknown }[])[0]?.n ?? 0);
    }

    const cols =
      parsed.star && parsed.baseCols.length === 0
        ? '*'
        : [
            ...(parsed.star ? ['*'] : []),
            ...parsed.baseCols.map((c) => quoteIdent(c)),
          ].join(', ');
    const orderBy = this.buildOrderBy();
    const { sql: limitSql, params: limitParams } = this.buildLimit();
    const [rows] = await pool.execute(
      `SELECT ${cols} FROM ${quoteIdent(this.table)} ${whereSql} ${orderBy} ${limitSql}`.trim(),
      [...whereParams, ...limitParams] as never[],
    );
    let data = toPlainRows(rows as Record<string, unknown>[]);

    if (parsed.embeds.length > 0) {
      data = await this.attachEmbeds(data, parsed.embeds);
    }

    return this.applyCardinality(data as Row[], count);
  }

  /** Resolve as relações embutidas com um `IN` por relação. */
  private async attachEmbeds(
    rows: Record<string, unknown>[],
    embeds: EmbedSpec[],
  ): Promise<Record<string, unknown>[]> {
    if (rows.length === 0) return rows;
    const baseCols = await getTableColumns(this.table);
    let out = rows;
    for (const embed of embeds) {
      const relCols = await getTableColumns(embed.table);
      const backFk = `${singular(this.table)}_id`;
      const toMany = relCols.has(backFk);
      // Coluna da FK: o hint `!fk` vence; senão, `<alias>_id`.
      // O hint vem como `<tabela>_<coluna>` (ex.: `deals_assigned_to`).
      let fwdFk = `${singular(embed.alias)}_id`;
      if (embed.fkHint) {
        const candidate = embed.fkHint.startsWith(`${this.table}_`)
          ? embed.fkHint.slice(this.table.length + 1)
          : embed.fkHint;
        if (baseCols.has(candidate)) fwdFk = candidate;
      }
      const toOneFk = baseCols.has(fwdFk) ? fwdFk : null;

      if (toMany) {
        const ids = [...new Set(out.map((r) => r.id))];
        const [relRows] = await getPool().execute(
          `SELECT * FROM ${quoteIdent(embed.table)} WHERE ${quoteIdent(backFk)} IN (${ids.map(() => '?').join(', ')})`,
          ids as never[],
        );
        const plain = toPlainRows(relRows as Record<string, unknown>[]);
        const byFk = new Map<unknown, Record<string, unknown>[]>();
        for (const rr of plain) {
          const k = rr[backFk];
          const list = byFk.get(k) ?? [];
          list.push(rr);
          byFk.set(k, list);
        }
        out = await Promise.all(
          out.map(async (row) => ({
            ...row,
            [embed.alias]: await this.projectEmbeds(
              byFk.get(row.id) ?? [],
              embed,
            ),
          })),
        );
      } else if (toOneFk) {
        const fkValues = [
          ...new Set(
            out.map((r) => r[toOneFk]).filter((v) => v != null),
          ),
        ];
        let byId = new Map<unknown, Record<string, unknown>>();
        if (fkValues.length > 0) {
          const [relRows] = await getPool().execute(
            `SELECT * FROM ${quoteIdent(embed.table)} WHERE id IN (${fkValues.map(() => '?').join(', ')})`,
            fkValues as never[],
          );
          const plain = toPlainRows(relRows as Record<string, unknown>[]);
          byId = new Map(plain.map((rr) => [rr.id, rr]));
        }
        out = await Promise.all(
          out.map(async (row) => {
            const rel = row[toOneFk] != null ? byId.get(row[toOneFk]) : undefined;
            const projected = rel
              ? (await this.projectEmbeds([rel], embed))[0]
              : null;
            return { ...row, [embed.alias]: projected ?? null };
          }),
        );
      } else {
        out = out.map((row) => ({ ...row, [embed.alias]: null }));
      }

      if (embed.inner) {
        out = out.filter((row) => {
          const v = row[embed.alias];
          return Array.isArray(v) ? v.length > 0 : v != null;
        });
      }
    }
    return out;
  }

  /** Aplica a projeção de colunas + relações aninhadas de um embed. */
  private async projectEmbeds(
    rows: Record<string, unknown>[],
    embed: EmbedSpec,
  ): Promise<Record<string, unknown>[]> {
    let projected = rows;
    if (embed.cols !== '*') {
      const wanted = splitTopLevel(embed.cols);
      projected = rows.map((r) => {
        const o: Record<string, unknown> = {};
        for (const c of wanted) o[c] = r[c];
        return o;
      });
    }
    if (embed.nested.length > 0) {
      // Relações aninhadas: reutiliza a lógica de attach com a
      // tabela do embed como base.
      const sub = new QueryBuilder(embed.table);
      projected = await sub.attachEmbedsForTable(
        projected,
        embed.nested,
        embed.table,
      );
    }
    return projected;
  }

  /** Variante de attachEmbeds para uma tabela-base arbitrária. */
  private async attachEmbedsForTable(
    rows: Record<string, unknown>[],
    embeds: EmbedSpec[],
    baseTable: string,
  ): Promise<Record<string, unknown>[]> {
    const prevTable = this.table;
    this.table = baseTable;
    try {
      return await this.attachEmbeds(rows, embeds);
    } finally {
      this.table = prevTable;
    }
  }

  private async ensureIds(): Promise<void> {
    const cols = await getTableColumns(this.table);
    if (!cols.has('id')) return;
    for (const row of this.values) {
      if (row.id === undefined || row.id === null) {
        row.id = randomUUID();
      }
    }
  }

  private async runInsert(upsert: boolean): Promise<DbResult<Result>> {
    await this.ensureIds();
    const pool = getPool();
    // Chaves `undefined` são omitidas (como o cliente Supabase faz):
    // um INSERT com NULL explícito quebraria colunas NOT NULL com default.
    const clean = this.values.map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(([, v]) => v !== undefined),
      ),
    );
    if (clean.length === 0) return { data: [] as unknown as Result, error: null };
    const keys = [...new Set(clean.flatMap((row) => Object.keys(row)))];
    const placeholders = clean
      .map(() => `(${keys.map(() => '?').join(', ')})`)
      .join(', ');
    const params: unknown[] = [];
    for (const row of clean) {
      for (const k of keys) params.push(normalizeParam(row[k] ?? null));
    }
    const colsSql = keys.map((k) => quoteIdent(k)).join(', ');
    let sql = `INSERT INTO ${quoteIdent(this.table)} (${colsSql}) VALUES ${placeholders}`;
    if (upsert) {
      if (this.upsertOptions.ignoreDuplicates) {
        sql = `INSERT IGNORE INTO ${quoteIdent(this.table)} (${colsSql}) VALUES ${placeholders}`;
      } else {
        const conflictCols = (this.upsertOptions.onConflict ?? '')
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const updateCols = keys.filter((k) => !conflictCols.includes(k));
        if (updateCols.length > 0) {
          sql += ` ON DUPLICATE KEY UPDATE ${updateCols
            .map((k) => `${quoteIdent(k)} = VALUES(${quoteIdent(k)})`)
            .join(', ')}`;
        } else {
          sql += ' ON DUPLICATE KEY UPDATE id = id';
        }
      }
    }
    await pool.execute(sql, params as never[]);

    if (!this.returning) return { data: null, error: null };
    return this.refetchInserted();
  }

  /** Re-lê as linhas inseridas (por id) quando houve `.select()`. */
  private async refetchInserted(): Promise<DbResult<Result>> {
    const cols = await getTableColumns(this.table);
    if (!cols.has('id')) {
      // Sem coluna `id` (ex.: member_presence): devolve o que foi
      // enviado, que é o melhor que o MySQL permite sem chave.
      return { data: this.values as unknown as Result, error: null };
    }
    const ids = this.values.map((r) => r.id);
    const parsed = parseSelect(this.returning ?? '*');
    const colsSql =
      parsed.star && parsed.baseCols.length === 0
        ? '*'
        : [
            ...(parsed.star ? ['*'] : []),
            ...parsed.baseCols.map((c) => quoteIdent(c)),
          ].join(', ');
    const [rows] = await getPool().execute(
      `SELECT ${colsSql} FROM ${quoteIdent(this.table)} WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids as never[],
    );
    let data = toPlainRows(rows as Record<string, unknown>[]);
    if (parsed.embeds.length > 0) {
      data = await this.attachEmbeds(data, parsed.embeds);
    }
    // Preserva a ordem de inserção.
    const byId = new Map(data.map((r) => [r.id, r]));
    data = ids
      .map((id) => byId.get(id))
      .filter((r): r is Record<string, unknown> => r !== undefined);
    return this.applyCardinality(data as Row[], null);
  }

  private async runUpdate(): Promise<DbResult<Result>> {
    const pool = getPool();
    const row = Object.fromEntries(
      Object.entries(this.values[0] ?? {}).filter(([, v]) => v !== undefined),
    );
    const keys = Object.keys(row);
    if (keys.length === 0) return { data: null, error: null };
    const setSql = keys
      .map((k) => `${quoteIdent(k)} = ?`)
      .join(', ');
    const setParams = keys.map((k) => normalizeParam(row[k]));
    let before: Record<string, unknown>[] | null = null;
    if (this.returning) {
      const { sql: whereSql, params: whereParams } = this.buildWhere();
      const [rows] = await pool.execute(
        `SELECT id FROM ${quoteIdent(this.table)} ${whereSql}`,
        whereParams as never[],
      );
      before = rows as Record<string, unknown>[];
    }
    const { sql: whereSql, params: whereParams } = this.buildWhere();
    await pool.execute(
      `UPDATE ${quoteIdent(this.table)} SET ${setSql} ${whereSql}`,
      [...setParams, ...whereParams] as never[],
    );
    if (!this.returning || !before) return { data: null, error: null };
    const ids = before.map((r) => r.id);
    if (ids.length === 0) return { data: [] as unknown as Result, error: null };
    const parsed = parseSelect(this.returning);
    const colsSql =
      parsed.star && parsed.baseCols.length === 0
        ? '*'
        : [
            ...(parsed.star ? ['*'] : []),
            ...parsed.baseCols.map((c) => quoteIdent(c)),
          ].join(', ');
    const [rows] = await pool.execute(
      `SELECT ${colsSql} FROM ${quoteIdent(this.table)} WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ids as never[],
    );
    let data = toPlainRows(rows as Record<string, unknown>[]);
    if (parsed.embeds.length > 0) {
      data = await this.attachEmbeds(data, parsed.embeds);
    }
    return this.applyCardinality(data as Row[], null);
  }

  private async runDelete(): Promise<DbResult<Result>> {
    const pool = getPool();
    let count: number | null = null;
    // `.delete({ count: 'exact' })` — conta antes de apagar, como o
    // PostgREST (usado para saber se a revogação achou o convite).
    if (this.selectOptions.count === 'exact') {
      const { sql: whereSql, params: whereParams } = this.buildWhere();
      const [rows] = await pool.execute(
        `SELECT COUNT(*) AS n FROM ${quoteIdent(this.table)} ${whereSql}`,
        whereParams as never[],
      );
      count = Number((rows as { n: unknown }[])[0]?.n ?? 0);
    }
    let before: Record<string, unknown>[] | null = null;
    if (this.returning) {
      const { sql: whereSql, params: whereParams } = this.buildWhere();
      const parsed = parseSelect(this.returning);
      const colsSql =
        parsed.star && parsed.baseCols.length === 0
          ? '*'
          : [
              ...(parsed.star ? ['*'] : []),
              ...parsed.baseCols.map((c) => quoteIdent(c)),
            ].join(', ');
      const [rows] = await pool.execute(
        `SELECT ${colsSql} FROM ${quoteIdent(this.table)} ${whereSql}`,
        whereParams as never[],
      );
      before = toPlainRows(rows as Record<string, unknown>[]);
      if (parsed.embeds.length > 0) {
        before = await this.attachEmbeds(before, parsed.embeds);
      }
    }
    const { sql: whereSql, params: whereParams } = this.buildWhere();
    await pool.execute(
      `DELETE FROM ${quoteIdent(this.table)} ${whereSql}`,
      whereParams as never[],
    );
    if (!this.returning) return { data: null, error: null, count };
    return { data: (before ?? []) as unknown as Result, error: null, count };
  }

  private applyCardinality(
    data: Row[],
    count: number | null,
  ): DbResult<Result> {
    if (this.singleRow) {
      if (data.length !== 1) {
        return {
          data: null,
          error: {
            message: 'JSON object requested, multiple (or no) rows returned',
            code: 'PGRST116',
          },
          count,
        };
      }
      // `.single()` devolve a linha (não um array).
      return { data: data[0] as unknown as Result, error: null, count };
    }
    if (this.maybeSingleRow) {
      if (data.length > 1) {
        return {
          data: null,
          error: {
            message: 'JSON object requested, multiple (or no) rows returned',
            code: 'PGRST116',
          },
          count,
        };
      }
      // maybeSingle devolve a linha única (ou null) — não um array.
      return {
        data: (data[0] ?? null) as unknown as Result,
        error: null,
        count,
      };
    }
    return { data: data as unknown as Result, error: null, count };
  }
}


function toDbError(err: unknown): DbError {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return {
      message: err.message,
      code: typeof code === 'string' ? code : undefined,
    };
  }
  return { message: String(err) };
}

// ------------------------------------------------------------
// Cliente — `db.from(tabela)` / `db.rpc(nome, params)`
// ------------------------------------------------------------

export interface DbClient {
  // Sem o tipo gerado do Supabase, o padrão é `Record<string, any>`:
  // quem precisar de tipagem forte passa a linha, ex.:
  // `db.from<Contact>('contacts')`. `any` aqui evita uma cascata
  // de casts `as unknown as` nos ~130 chamadores.
  from<T = Record<string, any>>(table: string): QueryBuilder<T>;
  rpc<T = unknown>(
    fn: string,
    params?: Record<string, unknown>,
  ): Promise<DbResult<T>>;
}

export function createDbClient(): DbClient {
  return {
    from<T = Record<string, any>>(table: string): QueryBuilder<T> {
      return new QueryBuilder<T>(table);
    },
    rpc<T = unknown>(
      fn: string,
      params: Record<string, unknown> = {},
    ): Promise<DbResult<T>> {
      return callRpc<T>(fn, params);
    },
  };
}

/** Cliente compartilhado (server-only — usa o pool mysql2). */
export const db: DbClient = createDbClient();
