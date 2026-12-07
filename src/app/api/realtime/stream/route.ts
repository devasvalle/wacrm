// GET /api/realtime/stream — Server-Sent Events (passo 7).
//
// Substitui o Realtime do Supabase: o navegador abre este stream
// uma vez e recebe os eventos de mensagem/conversa da sua conta na
// hora, sem polling. O hook `useRealtime` consome este endpoint.
//
// Autenticação pela sessão (cookie `wacrm_session`, como as demais
// rotas internas) — sem sessão, 401. O stream manda um comentário
// de heartbeat a cada 25 s para proxies não derrubarem a conexão
// ociosa. `force-dynamic`: nada aqui pode ser pré-renderizado.
//
// Limite conhecido: o hub é em memória e por instância — o deploy é
// um container único, então está certo; multi-instância precisaria
// de um barramento externo (ver `src/lib/realtime/hub.ts`).
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { subscribeRealtime } from '@/lib/realtime/hub';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HEARTBEAT_MS = 25_000;

export async function GET() {
  let accountId: string;
  try {
    const ctx = await getCurrentAccount();
    accountId = ctx.accountId;
  } catch (err) {
    return toErrorResponse(err);
  }

  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      unsubscribe = subscribeRealtime(accountId, (payload) => {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
        );
      });
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': heartbeat\n\n'));
        } catch {
          // Stream já fechado — o cancel abaixo limpa tudo.
        }
      }, HEARTBEAT_MS);
    },
    cancel() {
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Proxies (nginx) não devem bufferizar o stream.
      'X-Accel-Buffering': 'no',
    },
  });
}
