import { beforeEach, describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

import { signSessionCookie } from '@/lib/auth/session-cookie';

// O middleware não consulta o banco (Edge runtime): ele só verifica
// a assinatura HMAC do cookie `wacrm_session`. Um cookie assinado
// com o segredo certo = conectado; qualquer outra coisa = desconectado.

const SECRET = 'segredo-de-teste-com-32-caracteres-ou-mais';

async function signedCookie(): Promise<string> {
  const signed = await signSessionCookie('token-aleatorio-de-teste');
  if (!signed) throw new Error('SESSION_SECRET não configurada no teste');
  return signed;
}

function requestWithCookie(path: string, cookie: string | null): NextRequest {
  const req = new NextRequest(`https://app.test${path}`);
  if (cookie) req.cookies.set('wacrm_session', cookie);
  return req;
}

// Importado depois de configurar o segredo.
const { middleware } = await import('./middleware');

beforeEach(() => {
  process.env.SESSION_SECRET = SECRET;
});

describe('middleware — cookie de sessão assinado', () => {
  it('redireciona um usuário conectado de /login para /dashboard', async () => {
    const res = await middleware(
      requestWithCookie('/login', await signedCookie())
    );

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/dashboard');
  });

  it('redireciona um usuário desconectado de /dashboard para /login', async () => {
    const res = await middleware(requestWithCookie('/dashboard', null));

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('rejeita cookie com assinatura adulterada', async () => {
    const good = await signedCookie();
    const tampered = good.slice(0, -1) + (good.endsWith('0') ? '1' : '0');

    const res = await middleware(requestWithCookie('/dashboard', tampered));

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('rejeita cookie assinado com outro segredo', async () => {
    process.env.SESSION_SECRET = 'outro-segredo-diferente';
    const foreign = await signedCookie();
    process.env.SESSION_SECRET = SECRET;

    const res = await middleware(requestWithCookie('/dashboard', foreign));

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('redireciona um usuário conectado com token de convite para /join/<token>', async () => {
    const res = await middleware(
      requestWithCookie('/login?invite=abc123', await signedCookie())
    );

    expect(res.headers.get('location')).toContain('/join/abc123');
  });

  it('deixa passar (sem redirect) um usuário conectado numa página protegida', async () => {
    const res = await middleware(
      requestWithCookie('/dashboard', await signedCookie())
    );

    expect(res.headers.get('location')).toBeNull();
  });

  it('trata todo mundo como desconectado sem SESSION_SECRET', async () => {
    const cookie = await signedCookie();
    delete process.env.SESSION_SECRET;

    const res = await middleware(requestWithCookie('/dashboard', cookie));

    // O cookie foi assinado com o segredo, mas sem segredo no
    // ambiente o middleware não consegue verificar — fail closed.
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('devolve 401 (JSON) para /api/whatsapp/* sem sessão', async () => {
    const res = await middleware(requestWithCookie('/api/whatsapp/send', null));

    expect(res.status).toBe(401);
  });
});

describe('middleware — toda rota do dashboard exige sessão', () => {
  // Lê o grupo de rotas em vez de fixar uma lista, para uma página
  // nova em src/app/(dashboard)/ falhar aqui até entrar em
  // protectedPaths. /flows, /agents e /notifications já foram
  // esquecidas assim e renderizavam página quebrada para visitantes
  // desconectados em vez de redirecionar.
  const dashboardRoutes = readdirSync(join(__dirname, 'app', '(dashboard)'), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it('encontra o grupo de rotas do dashboard', () => {
    expect(dashboardRoutes).toContain('/dashboard');
  });

  it.each(dashboardRoutes)(
    'redireciona um visitante desconectado de %s para /login',
    async (route) => {
      const res = await middleware(requestWithCookie(route, null));

      expect(res.status).toBe(307);
      expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
    }
  );
});
