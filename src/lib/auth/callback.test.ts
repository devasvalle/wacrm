import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NEXT_PATH,
  loginFailurePath,
  parseResetToken,
  relativeRedirect,
  safeNextPath,
} from './callback';

describe('safeNextPath', () => {
  it('aceita um caminho absoluto da mesma origem, com query e hash', () => {
    expect(safeNextPath('/reset-password')).toBe('/reset-password');
    expect(safeNextPath('/join/abc-123')).toBe('/join/abc-123');
    expect(safeNextPath('/inbox?c=1#top')).toBe('/inbox?c=1#top');
    expect(safeNextPath('/')).toBe('/');
    expect(safeNextPath('  /dashboard  ')).toBe('/dashboard');
  });

  it('volta ao padrão quando next falta ou está vazio', () => {
    expect(safeNextPath(null)).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath(undefined)).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('   ')).toBe(DEFAULT_NEXT_PATH);
  });

  // `next` é entrada da query string; uma URL scheme-relative ou
  // absoluta faria do callback um open redirect com uma sessão nova.
  it('rejeita qualquer coisa que possa sair da origem', () => {
    expect(safeNextPath('//evil.example/x')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('/\\evil.example')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('https://evil.example/')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('javascript:alert(1)')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('evil.example')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('dashboard')).toBe(DEFAULT_NEXT_PATH);
  });

  it('rejeita caracteres de controle que poderiam partir o cabeçalho Location', () => {
    expect(safeNextPath('/ok\r\nSet-Cookie: x=y')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('/ok\nX')).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath('/ok\u0000')).toBe(DEFAULT_NEXT_PATH);
  });

  it('rejeita valores absurdamente longos', () => {
    expect(safeNextPath('/' + 'a'.repeat(5000))).toBe(DEFAULT_NEXT_PATH);
  });

  it('respeita um fallback dado pelo chamador', () => {
    expect(safeNextPath('//evil.example', '/login')).toBe('/login');
  });
});

describe('parseResetToken', () => {
  it('extrai o token da query', () => {
    expect(
      parseResetToken(
        new URLSearchParams('token=abc123&next=%2Freset-password')
      )
    ).toBe('abc123');
  });

  it('retorna null sem token ou com token vazio', () => {
    expect(
      parseResetToken(new URLSearchParams('next=%2Fdashboard'))
    ).toBeNull();
    expect(parseResetToken(new URLSearchParams('token='))).toBeNull();
    expect(parseResetToken(new URLSearchParams('token=%20%20'))).toBeNull();
  });
});

describe('loginFailurePath', () => {
  it('aponta para /login com o motivo que a página sabe explicar', () => {
    expect(loginFailurePath('link_expired')).toBe('/login?error=link_expired');
    expect(loginFailurePath('link_invalid')).toBe('/login?error=link_invalid');
  });
});

describe('relativeRedirect', () => {
  it('emite 303 com Location relativo e sem cache', () => {
    const res = relativeRedirect('/reset-password');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/reset-password');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  // O ponto: atrás de um túnel Cloudflare `request.nextUrl.origin`
  // é `https://localhost:3000`, então um Location absoluto não
  // resolve para lugar nenhum.
  it('nunca promove o caminho para URL absoluta', () => {
    const res = relativeRedirect('/dashboard');
    expect(res.headers.get('location')).not.toMatch(/^https?:/);
  });
});
