// ============================================================
// POST /api/auth/logout-all — sai de todas as sessões do usuário
// (todos os navegadores / dispositivos), como o `signOut` com
// `scope: 'global'` do Supabase fazia. O cookie desta aba também
// é apagado — o navegador volta para /login.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/session/server';
import { destroyAllUserSessions } from '@/lib/auth/sessions';
import { clearSessionCookie } from '@/lib/session/cookies';

export async function POST() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  await destroyAllUserSessions(user.id);
  await clearSessionCookie();
  return NextResponse.json({ ok: true });
}
