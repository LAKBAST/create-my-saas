import { useEffect, useState, type FormEvent } from "react";
import { Link, useLoaderData, useNavigate, useSearchParams, type LoaderFunctionArgs } from "react-router";
import styles from "../auth.module.css";
import { AuthCard } from "../components/auth-card";
import { OAuthButtons } from "../components/oauth-buttons";
import { ApiError } from "../lib/api.client";
import { useAuth } from "../lib/auth-context";
import { privatePageMetadata } from "../lib/seo";
import { safeNext } from "../lib/safe-next";

export function meta() { return privatePageMetadata({ title: "Iniciar sesión", description: "Accede a tu espacio de trabajo.", path: "/login" }); }

// The API sets this cookie next to the session. It is only a hint of what to draw while the session is checked.
function expectsSession(cookies: string | null) {
  const name = import.meta.env.VITE_CSRF_COOKIE_NAME ?? "csrf_token";
  return (cookies ?? "").split(";").some((cookie) => cookie.trim().startsWith(`${name}=`));
}

export function loader({ request }: LoaderFunctionArgs) { return expectsSession(request.headers.get("cookie")); }
export function clientLoader() { return expectsSession(document.cookie); }

export default function Login() {
  const sessionExpected = useLoaderData<typeof loader>();
  const { signIn, status } = useAuth();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setHydrated(true), 0); return () => clearTimeout(timer); }, []);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);

  useEffect(() => { if (status === "authenticated") navigate(safeNext(search.get("next")) ?? "/app", { replace: true }); }, [navigate, search, status]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError(undefined); setPending(true);
    try {
      await signIn(String(data.get("email")), String(data.get("password")));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "No se ha podido iniciar sesión.");
      setPending(false);
    }
  }

  // After signing in, the form stays until the panel is ready.
  if (!pending && (status === "authenticated" || (status === "loading" && sessionExpected))) return <main className="page-status" aria-live="polite">Comprobando tu sesión…</main>;

  return <AuthCard><h1>Inicia sesión</h1><p>Accede a tu espacio de trabajo.</p>{search.has("passwordChanged") && <p className={styles.notice} role="status">Contraseña actualizada. Inicia sesión con la nueva contraseña.</p>}{search.get("registered") && <p className={styles.notice} role="status">Hemos enviado un enlace de verificación a tu correo. Cuando termines, ya puedes iniciar sesión.</p>}<form className={styles.form} onSubmit={submit}><label>Correo electrónico<input name="email" type="email" autoComplete="email" placeholder="tu@empresa.com" required /></label><label>Contraseña<input name="password" type="password" autoComplete="current-password" placeholder="••••••••" required /></label>{error && <p className={styles.error} role="alert">{error}</p>}<button type="submit" disabled={pending || !hydrated}>{pending ? "Iniciando sesión…" : "Iniciar sesión"}</button></form><OAuthButtons /><p className={styles.footer}><Link to="/forgot-password">¿Has olvidado tu contraseña?</Link></p><p className={styles.footer}>¿Aún no tienes cuenta? <Link to={safeNext(search.get("next")) ? `/register?next=${encodeURIComponent(safeNext(search.get("next"))!)}` : "/register"}>Crear cuenta</Link></p></AuthCard>;
}
