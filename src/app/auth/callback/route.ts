// ============================================================
// GET /auth/callback — onde o link de redefinição de senha que
// o app emite aterrissa.
//
// PASSO 3 (adaptação MySQL): não há mais links do Supabase nem
// troca de código PKCE / OTP. O fluxo é:
//
//   1. `?token=...` ausente        → 303 para /login?error=link_invalid.
//   2. token existe, não usado e
//      dentro da validade (1h)     → 303 para o `next` validado
//                                     (normalmente /reset-password,
//                                     com o token na query).
//   3. token vencido / já usado    → 303 para /login?error=link_expired.
//      token desconhecido          → 303 para /login?error=link_invalid.
//
// O token NÃO é consumido aqui — só validado. Quem o consome é
// POST /api/auth/reset-password, quando a nova senha é gravada.
// Assim, abrir o link duas vezes antes de trocar a senha ainda
// funciona, e o erro "link expirado" só aparece quando de fato
// venceu ou já foi usado.
//
// `Location` é emitido como caminho relativo de propósito — ver
// `relativeRedirect` para o raciocínio sobre reverse proxy.
// ============================================================

import {
  loginFailurePath,
  parseResetToken,
  relativeRedirect,
  safeNextPath,
} from '@/lib/auth/callback';
import { checkPasswordResetToken } from '@/lib/auth/sessions';

// A validação é por requisição, por definição; nunca pré-renderizar.
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const next = safeNextPath(searchParams.get('next'));

  const token = parseResetToken(searchParams);
  if (!token) {
    return relativeRedirect(loginFailurePath('link_invalid'));
  }

  const check = await checkPasswordResetToken(token);
  if (!check.ok) {
    const reason = check.reason === 'invalid' ? 'link_invalid' : 'link_expired';
    return relativeRedirect(loginFailurePath(reason));
  }

  // Repassa o token para /reset-password, que o consome no POST.
  const destination = new URL(next, 'http://localhost');
  destination.searchParams.set('token', token);
  return relativeRedirect(`${destination.pathname}${destination.search}`);
}
