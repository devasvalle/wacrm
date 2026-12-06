import { beforeEach, describe, expect, it, vi } from 'vitest';

// A rota valida o token de reset no banco (sessions.ts) e 303 para
// o `next` validado com o token na query — sem trocar código PKCE
// nem OTP com o Supabase. O token só é consumido no POST de
// /api/auth/reset-password.
const mocks = vi.hoisted(() => ({
  checkPasswordResetToken: vi.fn(),
}));

vi.mock('@/lib/auth/sessions', () => ({
  checkPasswordResetToken: mocks.checkPasswordResetToken,
}));

import { GET } from './route';

function request(query: string): Request {
  return new Request(`http://localhost:3000/auth/callback?${query}`);
}

beforeEach(() => {
  mocks.checkPasswordResetToken.mockResolvedValue({
    ok: true,
    userId: 'user-1',
  });
});

describe('GET /auth/callback', () => {
  it('valida o token e redireciona para o next validado, com o token na query', async () => {
    const res = await GET(request('token=tok-123&next=%2Freset-password'));

    expect(mocks.checkPasswordResetToken).toHaveBeenCalledWith('tok-123');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/reset-password?token=tok-123');
  });

  it('usa /dashboard como next padrão', async () => {
    const res = await GET(request('token=tok-123'));
    expect(res.headers.get('location')).toBe('/dashboard?token=tok-123');
  });

  // `next` é entrada controlada pelo atacante: o callback acabou de
  // validar um token e não pode entregar o navegador a outra origem.
  it('recusa um next fora da origem e volta para /dashboard', async () => {
    for (const next of ['//evil.example', 'https://evil.example', '/\\x']) {
      const res = await GET(
        request(`token=tok-123&next=${encodeURIComponent(next)}`)
      );
      expect(res.headers.get('location')).toBe('/dashboard?token=tok-123');
    }
  });

  it('manda token vencido ou já usado para /login com link_expired', async () => {
    for (const reason of ['expired', 'used']) {
      mocks.checkPasswordResetToken.mockResolvedValue({
        ok: false,
        reason,
      });
      const res = await GET(request('token=tok-velho&next=%2Freset-password'));
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe('/login?error=link_expired');
    }
  });

  it('manda token desconhecido para /login com link_invalid', async () => {
    mocks.checkPasswordResetToken.mockResolvedValue({
      ok: false,
      reason: 'invalid',
    });
    const res = await GET(request('token=tok-falso&next=%2Freset-password'));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/login?error=link_invalid');
  });

  it('trata visita sem token como link inválido, sem tocar no banco', async () => {
    const res = await GET(request('next=%2Fdashboard'));

    expect(mocks.checkPasswordResetToken).not.toHaveBeenCalled();
    expect(res.headers.get('location')).toBe('/login?error=link_invalid');
  });

  it('emite Location relativo para o redirect funcionar atrás de reverse proxy', async () => {
    const res = await GET(request('token=tok-123&next=%2Fjoin%2Ftoken-1'));
    expect(res.headers.get('location')).toBe('/join/token-1?token=tok-123');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
