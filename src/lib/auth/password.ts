// ============================================================
// Hash de senha com scrypt (node:crypto) — sem nova dependência.
//
// Formato armazenado em `users.password_hash`:
//   scrypt$<salt em hex>$<hash em hex>
// Parâmetros: N=16384, r=8, p=1, chave de 64 bytes — custo
// equivalente ao padrão recomendado para senhas interativas.
// ============================================================

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/** Piso de senha — o mesmo que /signup e /reset-password já usavam. */
export const MIN_PASSWORD_LENGTH = 6;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      KEY_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      (err, derived) => {
        if (err) reject(err);
        else resolve(derived as Buffer);
      }
    );
  });
}

/**
 * Gera o hash a guardar no banco. O salt é aleatório por senha,
 * então duas senhas iguais geram hashes diferentes.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await scryptAsync(password, salt);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * Confere a senha digitada contra o hash guardado. Devolve false
 * para hash ausente/malformado em vez de lançar — senha errada e
 * conta sem senha têm o mesmo resultado no login (401 genérico).
 */
export async function verifyPassword(
  password: string,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length === 0 || expected.length !== KEY_LENGTH) return false;
  const actual = await scryptAsync(password, salt);
  return timingSafeEqual(actual, expected);
}
