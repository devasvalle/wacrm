"use client";

import { useEffect, useState } from "react";

/**
 * Count of conversations with at least one unread inbound message for
 * the current user. Used by the sidebar to surface a green dot on the
 * Inbox nav entry when the user is elsewhere in the app.
 *
 * Passo 4 (MySQL): sem Realtime — polling de
 * `/api/internal/inbox/unread-count` a cada 30 s.
 */
export function useTotalUnread(): number {
  const [total, setTotal] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch('/api/internal/inbox/unread-count');
        const body = await res.json().catch(() => ({}));
        if (cancelled || !res.ok) return;
        setTotal(body.total ?? 0);
      } catch {
        // Best-effort: o selo fica com o último valor conhecido.
      }
    };

    void load();
    const timer = setInterval(load, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return total;
}
