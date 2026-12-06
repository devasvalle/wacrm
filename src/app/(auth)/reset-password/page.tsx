'use client';

// ============================================================
// /reset-password — o formulário para onde o link de reset leva.
//
// O link chega em /auth/callback, que valida o token no banco e
// 303 para cá com `?token=...`. Na chegada, validamos o token
// via GET /api/auth/reset-password (sem consumi-lo) e mostramos
// o formulário — ou o estado "expirado", com caminho para pedir
// um link novo. O POST consome o token ao gravar a nova senha.
//
// Não é protegida pelo middleware de propósito: o estado
// "expirado" precisa ser alcançável sem login, e quem já está
// conectado não deve ser desviado da página de que precisa.
// ============================================================

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { CheckCircle, KeyRound, Loader2, MailX } from 'lucide-react';

type Status = 'checking' | 'ready' | 'expired' | 'done';

// `useSearchParams` tira o componente da pré-renderização estática
// sem um limite de Suspense — mesmo padrão de /login.
export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordPageInner />
    </Suspense>
  );
}

function ResetPasswordPageInner() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const t = useTranslations('ResetPasswordPage');

  const [status, setStatus] = useState<Status>(token ? 'checking' : 'expired');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Valida o token sem consumi-lo; sem token (ou inválido /
    // vencido / usado), o link não rende formulário.
    if (!token) return;
    fetch(`/api/auth/reset-password?token=${encodeURIComponent(token)}`, {
      cache: 'no-store',
    })
      .then((res) => {
        if (!cancelled) setStatus(res.ok ? 'ready' : 'expired');
      })
      .catch(() => {
        if (!cancelled) setStatus('expired');
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirmPassword) {
      setError(t('passwordsMismatch'));
      return;
    }
    // Mesmo piso de /signup.
    if (password.length < 6) {
      setError(t('passwordTooShort'));
      return;
    }
    if (!token) {
      setStatus('expired');
      return;
    }

    setSaving(true);
    let res: Response;
    try {
      res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });
    } catch {
      setError(t('serverUnreachable'));
      setSaving(false);
      return;
    }
    setSaving(false);

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      // 410 = o token venceu ou já foi usado entre a validação e o
      // envio — mostra o estado "expirado" em vez de erro genérico.
      if (res.status === 410) {
        setStatus('expired');
        return;
      }
      setError(body.error ?? t('resetFailed'));
      return;
    }
    setStatus('done');
  };

  if (status === 'checking') {
    return (
      <div className="bg-background flex min-h-screen items-center justify-center px-4">
        <div className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('checking')}
        </div>
      </div>
    );
  }

  if (status === 'expired') {
    return (
      <div className="bg-background flex min-h-screen items-center justify-center px-4">
        <Card className="border-border bg-card w-full max-w-md">
          <CardHeader className="items-center text-center">
            <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-amber-500/10">
              <MailX className="h-6 w-6 text-amber-400" />
            </div>
            <CardTitle className="text-foreground text-xl">
              {t('expiredTitle')}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('expiredDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Link href="/forgot-password">
              <Button className="bg-primary text-primary-foreground hover:bg-primary/90 h-10 w-full">
                {t('requestNewLink')}
              </Button>
            </Link>
            <Link href="/login">
              <Button
                variant="outline"
                className="border-border text-muted-foreground hover:bg-muted hover:text-foreground w-full"
              >
                {t('backToSignIn')}
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (status === 'done') {
    return (
      <div className="bg-background flex min-h-screen items-center justify-center px-4">
        <Card className="border-border bg-card w-full max-w-md">
          <CardHeader className="items-center text-center">
            <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
              <CheckCircle className="text-primary h-6 w-6" />
            </div>
            <CardTitle className="text-foreground text-xl">
              {t('successTitle')}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('successDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              className="bg-primary text-primary-foreground hover:bg-primary/90 h-10 w-full"
              onClick={() => {
                // Navegação total, como /login: o middleware que
                // protege /dashboard precisa ver o cookie de sessão
                // numa requisição nova de nível superior (issue #365).
                // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- reload deliberado para os cookies de auth chegarem ao middleware
                window.location.href = '/login';
              }}
            >
              {t('backToSignIn')}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="bg-background flex min-h-screen items-center justify-center px-4">
      <Card className="border-border bg-card w-full max-w-md">
        <CardHeader className="items-center text-center">
          <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
            <KeyRound className="text-primary h-6 w-6" />
          </div>
          <CardTitle className="text-foreground text-xl">
            {t('title')}
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            {t('desc')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {error && (
              <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                {error}
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="password" className="text-muted-foreground">
                {t('passwordLabel')}
              </Label>
              <Input
                id="password"
                type="password"
                autoComplete="new-password"
                placeholder={t('passwordPlaceholder')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label
                htmlFor="confirmPassword"
                className="text-muted-foreground"
              >
                {t('confirmPasswordLabel')}
              </Label>
              <Input
                id="confirmPassword"
                type="password"
                autoComplete="new-password"
                placeholder={t('confirmPasswordPlaceholder')}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-primary/20"
              />
            </div>

            <Button
              type="submit"
              disabled={saving}
              className="bg-primary text-primary-foreground hover:bg-primary/90 mt-2 h-10 w-full disabled:opacity-50"
            >
              {saving ? t('saving') : t('submit')}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
