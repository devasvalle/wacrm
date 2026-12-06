// ============================================================
// GET /api/auth/me — quem está conectado (para o cliente do
// navegador). 401 sem sessão válida.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/session/server';

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  return NextResponse.json({ user });
}
