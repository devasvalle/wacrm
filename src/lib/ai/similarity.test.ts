import { describe, it, expect } from 'vitest';
import {
  parseVector,
  cosineSimilarity,
  topKByCosineSimilarity,
} from './similarity';

describe('parseVector', () => {
  it('aceita o array já parseado (coluna JSON do mysql2)', () => {
    expect(parseVector([0.1, 0.2])).toEqual([0.1, 0.2]);
  });

  it('aceita o literal texto de toVectorLiteral', () => {
    expect(parseVector('[0.1,0.2]')).toEqual([0.1, 0.2]);
  });

  it('rejeita null, texto inválido e array vazio', () => {
    expect(parseVector(null)).toBeNull();
    expect(parseVector(undefined)).toBeNull();
    expect(parseVector('não é vetor')).toBeNull();
    expect(parseVector('[1,')).toBeNull();
    expect(parseVector([])).toBeNull();
    expect(parseVector({})).toBeNull();
  });

  it('rejeita array com valores não numéricos', () => {
    expect(parseVector([1, 'a'])).toBeNull();
    expect(parseVector([1, Number.NaN])).toBeNull();
    expect(parseVector([1, Number.POSITIVE_INFINITY])).toBeNull();
  });
});

describe('cosineSimilarity', () => {
  it('vale 1 para vetores idênticos', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
  });

  it('vale 0 para vetores ortogonais', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
  });

  it('vale -1 para vetores opostos', () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1);
  });

  it('ignora a magnitude (só a direção importa)', () => {
    expect(cosineSimilarity([2, 0], [5, 0])).toBeCloseTo(1);
  });

  it('vale 0 para vetor nulo ou dimensões diferentes', () => {
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });
});

describe('topKByCosineSimilarity', () => {
  const rows = [
    { id: 'a', embedding: [1, 0] },
    { id: 'b', embedding: [0, 1] },
    { id: 'c', embedding: [1, 1] },
    { id: 'd', embedding: null },
    { id: 'e', embedding: '[0,1]' },
  ];

  it('ordena por similaridade e corta em k', () => {
    const out = topKByCosineSimilarity([1, 0], rows, 2);
    expect(out.map((o) => o.row.id)).toEqual(['a', 'c']);
    expect(out[0].distance).toBeCloseTo(0);
    expect(out[1].distance).toBeCloseTo(1 - Math.SQRT1_2);
  });

  it('pula chunks sem embedding válido', () => {
    const out = topKByCosineSimilarity([0, 1], rows, 10);
    expect(out.map((o) => o.row.id)).toEqual(['b', 'e', 'c', 'a']);
  });

  it('devolve [] quando k é 0 ou não há candidatos', () => {
    expect(topKByCosineSimilarity([1, 0], rows, 0)).toEqual([]);
    expect(topKByCosineSimilarity([1, 0], [], 5)).toEqual([]);
  });
});
