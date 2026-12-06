// ============================================================
// Envio de links de auth (reset de senha, convites futuros).
//
// PENDÊNCIA — provedor de e-mail ainda não decidido (ver
// MYSQL-ADAPTATION.md, "Decisões pendentes"). Sem SMTP
// configurado, o link é apenas registrado no log do servidor
// para o operador copiar — o fluxo continua funcionando em
// desenvolvimento e em auto-hospedagem sem e-mail.
//
// Quando o provedor for escolhido, implementar `sendMail` aqui
// (SMTP ou API) e trocar o `console.warn` abaixo pela chamada
// real. A assinatura de `sendAuthLink` não muda.
// ============================================================

export type AuthLinkKind = 'password-reset' | 'invite';

export interface AuthLink {
  kind: AuthLinkKind;
  /** E-mail do destinatário. */
  email: string;
  /** URL completa que o usuário deve abrir. */
  url: string;
}

/**
 * "Envia" um link de auth. Hoje: registra no log do servidor com
 * destaque, porque não há provedor de e-mail configurado.
 * Devolve true quando o link foi registrado (o fluxo pode
 * continuar); false só se nem o log for possível.
 */
export function sendAuthLink(link: AuthLink): boolean {
  // TODO(provedor-email): trocar pelo envio real via SMTP/API.
  // Até lá o operador copia o link do log — nunca exponha este
  // log a terceiros: quem tem o link redefine a senha da conta.
  console.warn(
    `[auth] Sem provedor de e-mail configurado — link de ${link.kind} para ${link.email} (válido por 1h): ${link.url}`
  );
  return true;
}
