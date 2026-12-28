"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "./auth-provider";

const checking = <main className="page-status" aria-live="polite">Comprobando tu sesión…</main>;

/** ``fallback`` is shown while the session is checked and on the way to the login page. */
export function ProtectedPage({ children, fallback = checking }: { children: ReactNode; fallback?: ReactNode }) {
  const router = useRouter();
  const { status, takeSignOutDestination } = useAuth();

  useEffect(() => {
    if (status === "anonymous") router.replace(takeSignOutDestination() ?? "/login?next=" + encodeURIComponent(window.location.pathname + window.location.search));
  }, [router, status, takeSignOutDestination]);

  return status === "authenticated" ? children : fallback;
}
