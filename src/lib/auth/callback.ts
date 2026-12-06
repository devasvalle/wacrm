// ============================================================
// Helpers para /auth/callback — o destino dos links de
// redefinição de senha que o app emite.
//
// PASSO 3 (adaptação MySQL): não há mais links do Supabase
// (confirmação de e-mail, PKCE, OTP). O único link que o app
// emite hoje é o de reset de senha:
//   /auth/callback?token=<token>&next=/reset-password
// A rota valida o token no banco e 303 para /reset-password com
// o token na query; a página consome o token ao trocar a senha.
// Sem provedor de e-mail, o link vai para o log do servidor —
// ver `src/lib/auth/mail.ts`.
//
// Funções puras, fora do arquivo da rota para poderem ser testadas
// sem o encanamento de request do Next (o vitest roda com
// `environment: "node"` sem jsdom — ver vitest.config.ts).
// ============================================================

/** Para onde um link vai quando não traz um `next` aproveitável. */
export const DEFAULT_NEXT_PATH = '/dashboard';

/** Para onde vai um link que não pôde ser validado. */
export const LOGIN_PATH = '/login';

/**
 * Os valores de `?error=` que /login sabe explicar. Qualquer outro
 * valor emitido aqui precisa de mensagem na LoginPage.
 */
export type CallbackFailure =
  /** O token expirou (ou já foi usado). */
  | 'link_expired'
  /** Sem token, ou o token não existe no banco. */
  | 'link_invalid';

const MAX_NEXT_LENGTH = 2048;

/**
 * Converte o parâmetro `next` da query num caminho absoluto da
 * mesma origem.
 *
 * `next` é entrada da query string. Sem isso, `?next=//evil.example`
 * (ou `/\evil.example`, que navegadores tratam igual) faria do
 * callback um open redirect no momento em que a sessão é criada.
 * Regras: começa com uma única `/`, o segundo caractere não pode
 * ser `/` nem `\`, e nada de caracteres de controle (um CR/LF
 * partiria o cabeçalho Location). Qualquer outra coisa volta para
 * `fallback`.
 */
export function safeNextPath(
  raw: string | null | undefined,
  fallback: string = DEFAULT_NEXT_PATH
): string {
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_NEXT_LENGTH) return fallback;
  if (!value.startsWith('/')) return fallback;
  if (value.length > 1 && (value[1] === '/' || value[1] === '\\')) {
    return fallback;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return fallback;
  }
  return value;
}

/**
 * O token de reset que o link carrega (`?token=...`), ou null
 * quando ausente/vazio. O token em texto claro nunca é guardado
 * no banco — a rota confere o SHA-256 dele (ver
 * `src/lib/auth/sessions.ts`).
 */
export function parseResetToken(params: URLSearchParams): string | null {
  const token = params.get('token')?.trim();
  return token ? token : null;
}

export function loginFailurePath(reason: CallbackFailure): string {
  return `${LOGIN_PATH}?error=${reason}`;
}

/**
 * Um redirect cujo `Location` é um caminho *relativo*.
 *
 * `NextResponse.redirect()` exige URL absoluta, e montar uma a
 * partir da requisição quebra atrás de reverse proxy: um túnel
 * Cloudflare encaminha `Host: localhost:3000` com
 * `x-forwarded-proto: https`, então `request.nextUrl.origin` sai
 * como `https://localhost:3000` e não resolve para lugar nenhum.
 * Navegadores resolvem um `Location` relativo contra a URL que
 * realmente carregaram, o que funciona no localhost e atrás de
 * qualquer proxy. 303 faz o follow-up ser GET, qualquer que seja
 * o método que chegou.
 */
export function relativeRedirect(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      // Um callback que acabou de validar (ou não) um token nunca
      // deve ser servido do cache.
      'Cache-Control': 'no-store',
    },
  });
}
