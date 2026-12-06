// ============================================================
// Cookie de sessão assinado com HMAC-SHA256 (WebCrypto).
//
// EDGE-SAFE: este módulo roda no middleware (Edge runtime), então
// NÃO pode importar `node:crypto`, `mysql2` nem consultar o banco.
// A verificação aqui é só de integridade: o middleware confirma
// que o cookie foi emitido por nós (assinatura válida); a
// existência da sessão no MySQL é conferida no servidor
// (`src/lib/auth/sessions.ts`) a cada leitura do usuário.
//
// Formato do cookie: `<token>.<hmac-hex>`
//   - `token`: 32 bytes aleatórios em base64url (43 caracteres).
//   - `hmac`: HMAC-SHA256(SESSION_SECRET, token), em hex.
// ============================================================

/** Nome do cookie de sessão no navegador. */
export const SESSION_COOKIE_NAME = 'wacrm_session';

/** Validade da sessão: 30 dias (renovada a cada uso no servidor). */
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function getSecret(): string | null {
  return process.env.SESSION_SECRET ?? null;
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function hmacHex(secret: string, token: string): Promise<string> {
  const key = await importKey(secret);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(token)
  );
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Comparação em tempo constante (sem atalho no primeiro byte diferente). */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Assina um token de sessão e devolve o valor do cookie.
 * Devolve null quando SESSION_SECRET não está configurada — quem
 * chama deve tratar como erro de configuração, nunca assinar sem
 * segredo.
 */
export async function signSessionCookie(token: string): Promise<string | null> {
  const secret = getSecret();
  if (!secret) return null;
  return `${token}.${await hmacHex(secret, token)}`;
}

/**
 * Verifica a assinatura do cookie e devolve o token, ou null se
 * o formato estiver errado, a assinatura não conferir ou o segredo
 * não estiver configurado. Não toca no banco.
 */
export async function verifySessionCookie(
  value: string | null | undefined
): Promise<string | null> {
  const secret = getSecret();
  if (!secret || !value) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const token = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  if (!token || signature.length !== 64) return null;
  const expected = await hmacHex(secret, token);
  return constantTimeEqual(signature, expected) ? token : null;
}

/**
 * Opções do cookie de sessão (usadas ao gravar e ao limpar).
 * `secure` só em produção, para o login local em http funcionar.
 */
export function sessionCookieOptions(): {
  httpOnly: boolean;
  sameSite: 'lax';
  path: string;
  secure: boolean;
  maxAge: number;
} {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}
