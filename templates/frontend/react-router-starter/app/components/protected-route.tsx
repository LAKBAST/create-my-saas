import { useEffect, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { useAuth } from "../lib/auth-context";

/** Draws `fallback` until the session is confirmed and sends visitors without one to the sign-in page. */
export function ProtectedRoute({ children, fallback = <main className="page-status" aria-live="polite">Comprobando tu sesión…</main> }: { children: ReactNode; fallback?: ReactNode }) {
  const { status, takeSignOutDestination } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    if (status === "anonymous") {
      navigate(takeSignOutDestination() ?? `/login?next=${encodeURIComponent(location.pathname + location.search)}`, { replace: true });
    }
  }, [location.pathname, location.search, navigate, status, takeSignOutDestination]);

  return <>{status === "authenticated" ? children : fallback}</>;
}
