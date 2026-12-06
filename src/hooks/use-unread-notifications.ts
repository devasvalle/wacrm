"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/hooks/use-auth";

/**
 * Count of unread notifications for the current user. Used by the
 * sidebar to surface a badge on the Notifications nav entry.
 *
 * Passo 4 (MySQL): sem Realtime — polling de
 * `/api/internal/notifications/unread-count` a cada 30 s.
 */
export function useUnreadNotifications(): number {
  const { accountId } = useAuth();
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;

    const loadCount = async () => {
      try {
        const res = await fetch('/api/internal/notifications/unread-count');
        const body = await res.json().catch(() => ({}));
        if (cancelled || !res.ok) return;
        setCount(body.count ?? 0);
      } catch {
        // Best-effort: o selo fica com o último valor conhecido.
      }
    };

    void loadCount();
    const timer = setInterval(loadCount, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [accountId]);

  return accountId ? count : 0;
}
