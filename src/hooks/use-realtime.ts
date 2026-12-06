"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import type { Message, Conversation } from "@/types";

interface RealtimeEvent<T> {
  eventType: "INSERT" | "UPDATE" | "DELETE";
  new: T;
  old: Partial<T>;
}

interface UseRealtimeOptions {
  channelName: string;
  onMessageEvent?: (event: RealtimeEvent<Message>) => void;
  onConversationEvent?: (event: RealtimeEvent<Conversation>) => void;
  enabled?: boolean;
}

/**
 * Passo 4 (MySQL): o Realtime do Supabase não existe aqui — este hook
 * vira um stub que mantém a interface dos consumidores
 * (`isConnected` sempre falso, `unsubscribe` sem efeito). As telas
 * que dependiam dele já recarregam os dados por fetch; a atualização
 * ao vivo por polling fica para o passo 7.
 */
export function useRealtime({
  enabled = true,
}: UseRealtimeOptions) {
  const [isConnected] = useState(false);
  const unsubscribeRef = useRef(() => {});

  useEffect(() => {
    if (!enabled) return;
    // Sem canal realtime no passo 4 — nada para assinar.
  }, [enabled]);

  const unsubscribe = useCallback(() => {
    unsubscribeRef.current();
  }, []);

  return { isConnected, unsubscribe };
}
