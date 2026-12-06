import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SESSION_COOKIE_NAME,
  signSessionCookie,
  verifySessionCookie,
} from './session-cookie';

const SECRET = 'segredo-de-teste-com-32-caracteres-ou-mais';

beforeEach(() => {
  process.env.SESSION_SECRET = SECRET;
});

afterEach(() => {
  delete process.env.SESSION_SECRET;
});

describe('cookie de sessão assinado (HMAC-SHA256, WebCrypto)', () => {
  it('assina e verifica o mesmo token', async () => {
    const signed = await signSessionCookie('token-abc');
    expect(signed).toContain('token-abc.');
    expect(await verifySessionCookie(signed)).toBe('token-abc');
  });

  it('rejeita assinatura adulterada', async () => {
    const signed = await signSessionCookie('token-abc');
    const tampered = signed!.slice(0, -1) + (signed!.endsWith('0') ? '1' : '0');
    expect(await verifySessionCookie(tampered)).toBeNull();
  });

  it('rejeita token trocado com assinatura de outro token', async () => {
    const signed = await signSessionCookie('token-abc');
    const signature = signed!.split('.')[1];
    expect(await verifySessionCookie(`token-outro.${signature}`)).toBeNull();
  });

  it('rejeita cookie assinado com outro segredo', async () => {
    const signed = await signSessionCookie('token-abc');
    process.env.SESSION_SECRET = 'outro-segredo-com-32-caracteres-xxxxx';
    expect(await verifySessionCookie(signed)).toBeNull();
  });

  it('rejeita valores malformados ou ausentes', async () => {
    expect(await verifySessionCookie(null)).toBeNull();
    expect(await verifySessionCookie(undefined)).toBeNull();
    expect(await verifySessionCookie('')).toBeNull();
    expect(await verifySessionCookie('sem-ponto')).toBeNull();
    expect(await verifySessionCookie('.só-assinatura')).toBeNull();
  });

  it('devolve null ao assinar e ao verificar sem SESSION_SECRET', async () => {
    delete process.env.SESSION_SECRET;
    expect(await signSessionCookie('token-abc')).toBeNull();
    expect(await verifySessionCookie('token-abc.abc')).toBeNull();
  });

  it('usa o nome de cookie esperado', () => {
    expect(SESSION_COOKIE_NAME).toBe('wacrm_session');
  });
});
