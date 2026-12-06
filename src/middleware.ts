// ============================================================
// Middleware — protege rotas por cookie de sessão assinado.
//
// PASSO 3 (adaptação MySQL): o Supabase saiu. O middleware roda
// em Edge runtime e NÃO pode importar mysql2 nem consultar o
// banco, então ele só verifica a assinatura HMAC do cookie
// (`src/lib/auth/session-cookie.ts`, WebCrypto). A existência da
// sessão no MySQL é conferida no servidor a cada leitura do
// usuário (`getCurrentUser()`); um cookie assinado cuja sessão
// foi apagada (logout) passa aqui e cai no 401 das rotas / no
// redirecionamento das páginas — comportamento seguro.
//
// Sem SESSION_SECRET configurado, ninguém é reconhecido como
// conectado (aviso no log, uma vez por processo).
// ============================================================

import { NextResponse, type NextRequest } from 'next/server';

import { verifySessionCookie } from '@/lib/auth/session-cookie';

let warnedMissingSecret = false;

async function hasValidSessionCookie(request: NextRequest): Promise<boolean> {
  if (!process.env.SESSION_SECRET) {
    if (!warnedMissingSecret) {
      warnedMissingSecret = true;
      console.warn(
        '[middleware] SESSION_SECRET não configurada — nenhuma sessão será reconhecida. Veja .env.local.example.'
      );
    }
    return false;
  }
  const token = await verifySessionCookie(
    request.cookies.get('wacrm_session')?.value
  );
  return token !== null;
}

export async function middleware(request: NextRequest) {
  const signedIn = await hasValidSessionCookie(request);

  // Páginas de auth - redireciona para o dashboard se já conectado.
  // Exceção: com token de convite na query, manda o usuário já
  // conectado para /join/<token> para aceitar o convite em um clique.
  // Sem isso, um link de convite encaminhado para quem já está
  // conectado cairia silenciosamente no /dashboard.
  if (
    signedIn &&
    (request.nextUrl.pathname === '/login' ||
      request.nextUrl.pathname === '/signup' ||
      request.nextUrl.pathname === '/forgot-password')
  ) {
    const url = request.nextUrl.clone();
    const inviteToken = request.nextUrl.searchParams.get('invite');
    if (
      inviteToken &&
      (request.nextUrl.pathname === '/login' ||
        request.nextUrl.pathname === '/signup')
    ) {
      url.pathname = `/join/${encodeURIComponent(inviteToken)}`;
      url.search = '';
    } else {
      url.pathname = '/dashboard';
      url.search = '';
    }
    return NextResponse.redirect(url);
  }

  // Páginas protegidas - redireciona para o login se não autenticado
  // Toda rota de primeiro nível em src/app/(dashboard)/ pertence aqui —
  // middleware.test.ts lê esse diretório e falha se faltar alguma.
  const protectedPaths = [
    '/dashboard',
    '/inbox',
    '/contacts',
    '/pipelines',
    '/broadcasts',
    '/automations',
    '/flows',
    '/agents',
    '/notifications',
    '/settings',
  ];
  if (
    !signedIn &&
    protectedPaths.some((path) => request.nextUrl.pathname.startsWith(path))
  ) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  // Rotas de API que precisam de auth (exceto webhooks)
  if (
    !signedIn &&
    request.nextUrl.pathname.startsWith('/api/whatsapp/') &&
    !request.nextUrl.pathname.includes('/webhook')
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
