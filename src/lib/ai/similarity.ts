// ============================================================
// Similaridade de cosseno para a busca semântica da base de
// conhecimento (passo 7).
//
// O MySQL 8 não tem coluna de vetor (pgvector), então o embedding
// vive como JSON em `ai_knowledge_chunks.embedding` e a similaridade
// é calculada aqui, em TypeScript — sem dependência nova. A base de
// conhecimento de uma loja tem poucos chunks, então carregar os
// embeddings da conta e ordenar em memória é barato (no máximo
// algumas centenas de vetores de 1536 dims).
// ============================================================

/**
 * Converte um valor de embedding para `number[]`: aceita o array já
 * parseado (é o que o mysql2 devolve de uma coluna JSON), o literal
 * texto `[0.1,0.2,...]` (o que `toVectorLiteral` grava) ou null.
 * Devolve null quando o valor não é um vetor válido.
 */
export function parseVector(value: unknown): number[] | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  if (parsed.length === 0) return null;
  if (!parsed.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return null;
  }
  return parsed as number[];
}

/**
 * Similaridade de cosseno entre dois vetores, entre -1 e 1.
 * Vetor nulo, de dimensão diferente ou vazio devolve 0 — na
 * recuperação, um chunk sem vetor válido simplesmente não rankeia.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Ordena os candidatos por similaridade com a query e devolve os `k`
 * melhores. `distance` é `1 - similaridade`, igual ao operador `<=>`
 * do pgvector (0 = idêntico, 2 = oposto).
 */
export function topKByCosineSimilarity<T extends { embedding: unknown }>(
  query: number[],
  rows: T[],
  k: number
): { row: T; similarity: number; distance: number }[] {
  if (k <= 0) return [];
  const scored = rows
    .map((row) => {
      const vector = parseVector(row.embedding);
      if (!vector) return null;
      const similarity = cosineSimilarity(query, vector);
      return { row, similarity, distance: 1 - similarity };
    })
    .filter((s): s is NonNullable<typeof s> => s !== null);
  scored.sort((x, y) => y.similarity - x.similarity);
  return scored.slice(0, k);
}
