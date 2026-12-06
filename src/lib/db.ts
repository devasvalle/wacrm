// ============================================================
// Acesso ao MySQL — pool compartilhado (mysql2/promise).
//
// PASSO 3 da adaptação MySQL: este módulo é a base de dados que
// o login próprio usa. A camada de dados completa (substituir os
// `.from()` do Supabase no resto do app) é o passo 4.
//
// IMPORTANTE: módulo server-only. Nunca importe de componentes
// "use client" — o pool abre conexões TCP com o banco.
//
// Configuração (ver .env.local.example):
//   DATABASE_URL=mysql://usuario:senha@host:3306/banco
//   — ou, separadas —
//   MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
// ============================================================

import mysql, {
  type Pool,
  type PoolConnection,
  type RowDataPacket,
} from 'mysql2/promise';

declare global {
  // Em dev o Next recarrega módulos a cada save; sem o cache global
  // cada reload criaria um pool novo e esgotaria as conexões.
  var __wacrmPool: Pool | undefined;
}

function createPoolFromEnv(): Pool {
  const url = process.env.DATABASE_URL;
  if (url) {
    return mysql.createPool(url);
  }
  return mysql.createPool({
    host: process.env.MYSQL_HOST ?? '127.0.0.1',
    port: Number(process.env.MYSQL_PORT ?? 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
    // O app abre poucas conexões simultâneas (rotas de API + RSC);
    // 10 é suficiente e não estoura o limite padrão do MySQL.
    connectionLimit: 10,
    // DATETIME volta como Date (e não string), como o app espera.
    dateStrings: false,
  });
}

export function getPool(): Pool {
  if (!globalThis.__wacrmPool) {
    globalThis.__wacrmPool = createPoolFromEnv();
  }
  return globalThis.__wacrmPool;
}

/**
 * Roda uma query com parâmetros (prepared statement) e devolve as
 * linhas como objetos simples. Erros do MySQL sobem como exceção —
 * quem chama decide como mapear (ver `toErrorResponse` em
 * `src/lib/auth/account.ts` para o padrão das rotas de API).
 */
export async function query<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const [rows] = await getPool().execute(sql, params as never[]);
  return rows as T[];
}

/** Uma linha ou null — atalho para os `... LIMIT 1` do auth. */
export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

export type DbConnection = PoolConnection;

/**
 * Roda `fn` dentro de uma transação (BEGIN/COMMIT, ROLLBACK se
 * `fn` lançar). Usado no cadastro (usuário + conta + perfil) e no
 * resgate de convite, que precisam ser atômicos.
 */
export async function withTransaction<T>(
  fn: (conn: DbConnection) => Promise<T>
): Promise<T> {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** Query dentro de uma transação (mesma assinatura de `query`). */
export async function txQuery<T = Record<string, unknown>>(
  conn: DbConnection,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const [rows] = await conn.execute(sql, params as never[]);
  return rows as T[];
}

export type { RowDataPacket };
