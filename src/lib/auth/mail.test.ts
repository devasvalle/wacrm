import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// O envio é best-effort e nunca pode quebrar o login: sem SMTP
// o link vai para o log; com SMTP, uma falha de envio devolve
// false e também registra o link no log para o operador reenviar.

const sendMail = vi.fn();
const createTransport = vi.fn((..._args: unknown[]) => ({ sendMail }));

vi.mock('nodemailer', () => ({
  default: {
    createTransport: (...args: unknown[]) => createTransport(...args),
  },
}));

const { sendAuthLink } = await import('./mail');

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  sendMail.mockResolvedValue({ messageId: 'msg-1' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.restoreAllMocks();
});

function configureSmtp() {
  process.env.SMTP_USER = 'leandevas@gmail.com';
  process.env.SMTP_APP_PASSWORD = 'abcd efgh ijkl mnop';
}

describe('sendAuthLink', () => {
  it('sem SMTP configurado, registra o link no log e retorna true', async () => {
    delete process.env.SMTP_USER;
    delete process.env.SMTP_APP_PASSWORD;

    const ok = await sendAuthLink({
      kind: 'password-reset',
      email: 'user@example.com',
      url: 'https://crm.example.com/auth/callback?token=abc',
    });

    expect(ok).toBe(true);
    expect(createTransport).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
    const warned = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[0]))
      .join(' ');
    expect(warned).toContain('user@example.com');
    expect(warned).toContain('https://crm.example.com/auth/callback?token=abc');
  });

  it('com SMTP, envia o reset via Gmail e retorna true', async () => {
    configureSmtp();

    const ok = await sendAuthLink({
      kind: 'password-reset',
      email: 'user@example.com',
      url: 'https://crm.example.com/auth/callback?token=abc',
    });

    expect(ok).toBe(true);
    expect(createTransport).toHaveBeenCalledWith({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: 'leandevas@gmail.com', pass: 'abcd efgh ijkl mnop' },
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0] as Record<string, unknown>;
    expect(mail.from).toContain('leandevas@gmail.com');
    expect(mail.to).toBe('user@example.com');
    expect(String(mail.subject)).toContain('senha');
    expect(String(mail.text)).toContain(
      'https://crm.example.com/auth/callback?token=abc',
    );
  });

  it('convite usa assunto próprio e o link no corpo', async () => {
    configureSmtp();

    await sendAuthLink({
      kind: 'invite',
      email: 'guest@example.com',
      url: 'https://crm.example.com/join/token-1',
    });

    const mail = sendMail.mock.calls[0][0] as Record<string, unknown>;
    expect(String(mail.subject)).toContain('Convite');
    expect(String(mail.text)).toContain('https://crm.example.com/join/token-1');
  });

  it('falha no envio retorna false e registra o link no log', async () => {
    configureSmtp();
    sendMail.mockRejectedValueOnce(new Error('535-5.7.8 Username and Password not accepted'));

    const ok = await sendAuthLink({
      kind: 'password-reset',
      email: 'user@example.com',
      url: 'https://crm.example.com/auth/callback?token=abc',
    });

    expect(ok).toBe(false);
    expect(console.error).toHaveBeenCalled();
    const warned = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[0]))
      .join(' ');
    expect(warned).toContain('https://crm.example.com/auth/callback?token=abc');
  });
});
