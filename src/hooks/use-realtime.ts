"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import type { Message, Conversation } from "@/types";
import { parseRealtimePayload } from "@/lib/realtime/events";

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
 * Realtime via SSE (passo 7 — MySQL).
 *
 * Substitui o canal do Supabase Realtime: o navegador abre
 * `GET /api/realtime/stream` (EventSource) e recebe os eventos de
 * mensagem/conversa da sua conta. A interface é a mesma de antes —
 * `isConnected`, `unsubscribe`, `onMessageEvent` /
 * `onConversationEvent` — então inbox e dashboard não mudam.
 *
 * `channelName` ficou só por compatibilidade (os consumidores já o
 * passavam); o stream é por conta, não por canal. EventSource
 * reconecta sozinho quando cai; cada reconexão dispara o resync que
 * os consumidores já fazem quando `isConnected` volta a true.
 */
export function useRealtime({
  onMessageEvent,
  onConversationEvent,
  enabled = true,
}: UseRealtimeOptions) {
  const [isConnected, setIsConnected] = useState(false);
  const sourceRef = useRef<EventSource | null>(null);
  const callbacksRef = useRef({ onMessageEvent, onConversationEvent });
  callbacksRef.current = { onMessageEvent, onConversationEvent };

  useEffect(() => {
    if (!enabled) return;
    if (typeof EventSource === "undefined") return;

    const source = new EventSource("/api/realtime/stream");
    sourceRef.current = source;
    source.onopen = () => setIsConnected(true);
    source.onerror = () => setIsConnected(false);
    source.onmessage = (event) => {
      const payload = parseRealtimePayload(event.data);
      if (!payload) return;
      if (payload.type === "message") {
        callbacksRef.current.onMessageEvent?.({
          eventType: payload.eventType,
          new: payload.message as unknown as Message,
          old: {},
        });
      } else {
        callbacksRef.current.onConversationEvent?.({
          eventType: payload.eventType,
          new: payload.conversation as unknown as Conversation,
          old: {},
        });
      }
    };

    return () => {
      source.close();
      sourceRef.current = null;
      setIsConnected(false);
    };
  }, [enabled]);

  const unsubscribe = useCallback(() => {
    sourceRef.current?.close();
    sourceRef.current = null;
    setIsConnected(false);
  }, []);

  return { isConnected, unsubscribe };
}
