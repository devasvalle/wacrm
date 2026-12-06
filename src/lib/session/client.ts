// ============================================================
// Sessão no navegador (client components).
//
// PASSO 3: substitui o cliente Supabase do navegador. Não há mais
// tokens no `localStorage` nem refresh automático: a sessão vive
// num cookie httpOnly gerido pelo servidor, e este cliente só
// pergunta ao servidor quem está conectado (`GET /api/auth/me`)
// e pede logout (`POST /api/auth/logout`).
//
// A superfície `auth.*` é propositalmente parecida com a do
// Supabase para as páginas de auth / convite mudarem pouco.
// Código novo deve preferir `fetch("/api/auth/me")` direto.
// ============================================================

export interface BrowserSessionUser {
  id: string;
  email: string;
}

interface AuthClient {
  auth: {
    getUser(): Promise<{
      data: { user: BrowserSessionUser | null };
      error: null;
    }>;
    getSession(): Promise<{
      data: { session: { user: BrowserSessionUser } | null };
      error: null;
    }>;
    signOut(): Promise<{ error: null }>;
    /**
     * Troca a senha do usuário conectado (rota /api/auth/change-password).
     * A redefinição por link usa /api/auth/reset-password com o token.
     */
    updateUser(input: { password: string }): Promise<{
      data: unknown;
      error: { message: string } | null;
    }>;
    onAuthStateChange(
      _callback: (
        event: string,
        session: { user: BrowserSessionUser } | null
      ) => void
    ): {
      data: { subscription: { unsubscribe(): void } };
    };
  };
}

// Singleton — um cliente por sessão do navegador, como antes.
let browserClient: AuthClient | undefined;

async function fetchMe(): Promise<BrowserSessionUser | null> {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json()) as { user?: BrowserSessionUser };
    return body.user ?? null;
  } catch {
    return null;
  }
}

export function createClient(): AuthClient {
  if (browserClient) return browserClient;

  browserClient = {
    auth: {
      async getUser() {
        return { data: { user: await fetchMe() }, error: null };
      },
      async getSession() {
        const user = await fetchMe();
        return { data: { session: user ? { user } : null }, error: null };
      },
      async signOut() {
        try {
          await fetch('/api/auth/logout', { method: 'POST' });
        } catch {
          // Mesmo sem rede, o cookie expira sozinho; o logout local
          // (limpar o estado) acontece na página que chamou.
        }
        return { error: null };
      },
      async updateUser(input: { password: string }) {
        try {
          const res = await fetch('/api/auth/change-password', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: input.password }),
          });
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as {
              error?: string;
            };
            return {
              data: null,
              error: {
                message: body.error ?? 'Não foi possível trocar a senha.',
              },
            };
          }
          return { data: {}, error: null };
        } catch {
          return {
            data: null,
            error: { message: 'Não foi possível conectar ao servidor.' },
          };
        }
      },
      // Não há mais eventos de auth no navegador (o cookie é
      // httpOnly e o servidor não empurra mudanças). As páginas que
      // precisam reagir a login/logout navegam com reload total.
      onAuthStateChange() {
        return { data: { subscription: { unsubscribe() {} } } };
      },
    },
  };

  return browserClient;
}
