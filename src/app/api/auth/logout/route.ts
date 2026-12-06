// ============================================================
// POST /api/auth/logout — saída (apaga a sessão e o cookie).
// ============================================================

import { NextResponse } from 'next/server';

import { clearSessionCookie } from '@/lib/session/cookies';

export async function POST() {
  await clearSessionCookie();
  return NextResponse.json({ ok: true });
}
