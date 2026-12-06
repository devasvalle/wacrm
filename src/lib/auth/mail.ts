// ============================================================
// Envio de links de auth (reset de senha e convites) por e-mail.
//
// Provedor: Gmail via SMTP (decisão do Leandro, 06/12/2026).
// Remetente: leandevas@gmail.com, autenticado com "senha de
// app" do Google — nunca com a senha normal da conta.
//
// Configuração (ver `.env.local.example`):
//   SMTP_USER=leandevas@gmail.com
//   SMTP_APP_PASSWORD=<senha de app de 16 caracteres>
//
// Sem essas variáveis, o link é apenas registrado no log do
// servidor para o operador copiar (comportamento anterior) — o
// fluxo continua funcionando, só não envia e-mail. Se o envio
// falhar (senha errada, rede, limite do Gmail), o erro é
// registrado e o link volta para o log como fallback; o login
// nunca quebra por causa do e-mail.
// ============================================================

import nodemailer from 'nodemailer';

export type AuthLinkKind = 'password-reset' | 'invite';

export interface AuthLink {
  kind: AuthLinkKind;
  /** E-mail do destinatário. */
  email: string;
  /** URL completa que o usuário deve abrir. */
  url: string;
}

function isMailConfigured(): boolean {
  return Boolean(
    process.env.SMTP_USER?.trim() && process.env.SMTP_APP_PASSWORD?.trim(),
  );
}

/** Registra o link no log do servidor (fallback / sem SMTP). */
function logLink(link: AuthLink): void {
  // Nunca exponha este log a terceiros: quem tem o link redefine
  // a senha da conta (reset) ou entra na conta (convite).
  console.warn(
    `[auth] Link de ${link.kind} para ${link.email} (válido por 1h): ${link.url}`,
  );
}

function subjectFor(kind: AuthLinkKind): string {
  return kind === 'password-reset'
    ? 'Redefinir sua senha no wacrm'
    : 'Convite para entrar no wacrm';
}

function bodyFor(link: AuthLink): string {
  if (link.kind === 'password-reset') {
    return [
      'Você pediu para redefinir sua senha no wacrm.',
      '',
      `Abra este link para criar uma nova senha (válido por 1 hora): ${link.url}`,
      '',
      'Se não foi você, ignore este e-mail — sua senha não muda.',
    ].join('\n');
  }
  return [
    'Você foi convidado(a) para entrar no wacrm.',
    '',
    `Abra este link para criar sua conta e entrar (válido por 1 hora): ${link.url}`,
    '',
    'Se não esperava este convite, ignore este e-mail.',
  ].join('\n');
}

/**
 * Envia um link de auth por e-mail. Devolve true quando o e-mail
 * foi enviado (ou quando não há SMTP configurado e o link ficou
 * no log, como antes); false quando o envio foi tentado e falhou —
 * nesse caso o link também vai para o log, para o operador
 * reenviar por outro canal.
 */
export async function sendAuthLink(link: AuthLink): Promise<boolean> {
  const from = process.env.SMTP_USER?.trim();
  const appPassword = process.env.SMTP_APP_PASSWORD?.trim();
  if (!from || !appPassword) {
    console.warn(
      '[auth] Sem SMTP configurado — link registrado no log do servidor.',
    );
    logLink(link);
    return true;
  }

  try {
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: from, pass: appPassword },
    });
    await transporter.sendMail({
      from: `"wacrm" <${from}>`,
      to: link.email,
      subject: subjectFor(link.kind),
      text: bodyFor(link),
    });
    return true;
  } catch (err) {
    console.error(
      `[auth] Falha ao enviar e-mail de ${link.kind} para ${link.email}:`,
      err,
    );
    logLink(link);
    return false;
  }
}
