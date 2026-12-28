"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import styles from "../auth.module.css";
import { PRODUCT_NAME } from "../lib/brand";
import { ApiError, sessionExpected } from "../lib/api";
import { useAuth } from "../components/auth-provider";
import { OAuthButtons } from "../components/oauth-buttons";
import { safeNext } from "../lib/safe-next";

const loading = <main className="page-status">Cargando…</main>;
const noChanges = () => () => undefined;

function LoginForm() {
  const router = useRouter();
  const search = useSearchParams();
  const destination = safeNext(search.get("next")) ?? "/app";
  const { signIn, status } = useAuth();
  // The server cannot tell, so its HTML never brings the form.
  const returning = useSyncExternalStore(noChanges, sessionExpected, () => true);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (status === "authenticated") router.replace(destination);
  }, [router, status, destination]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setError(undefined);
    setSubmitting(true);
    try {
      await signIn(String(values.get("email")), String(values.get("password")));
      router.replace(destination);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "No se ha podido iniciar sesión.");
    } finally { setSubmitting(false); }
  }

  // With a session the form is never drawn.
  if (status === "authenticated" || (status === "loading" && returning)) return loading;
  return <main className={styles.page}><section className={styles.box}><div className={styles.brand}><span aria-hidden="true">{PRODUCT_NAME.slice(0, 1)}</span>{PRODUCT_NAME}</div><h1>Inicia sesión</h1><p>Accede a tu espacio de trabajo.</p>{search.has("passwordChanged") && <p className={styles.notice} role="status">Contraseña actualizada. Inicia sesión con la nueva contraseña.</p>}<form className={styles.form} onSubmit={submit}><label>Correo electrónico<input name="email" type="email" autoComplete="email" placeholder="tu@empresa.com" required /></label><label>Contraseña<input name="password" type="password" autoComplete="current-password" placeholder="••••••••" required /></label>{error && <p className={styles.error} role="alert">{error}</p>}<button type="submit" disabled={submitting}>{submitting ? "Iniciando sesión…" : "Iniciar sesión"}</button></form><OAuthButtons /><p className={styles.footer}><Link href="/forgot-password">¿Has olvidado tu contraseña?</Link></p><p className={styles.footer}>¿Aún no tienes cuenta? <Link href={destination === "/app" ? "/register" : `/register?next=${encodeURIComponent(destination)}`}>Crear cuenta</Link></p></section></main>;
}

export default function LoginPage() {
  return <Suspense fallback={loading}><LoginForm /></Suspense>;
}
