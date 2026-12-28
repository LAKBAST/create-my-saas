"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, startTransition, use, useEffect, useOptimistic, useRef, useState, type MouseEvent, type ReactNode } from "react";
import styles from "./app-shell.module.css";
import { useAuth } from "./auth-provider";
import { Icon, type IconName } from "./icons";
import { SectionLoading } from "./loading";
import { useScrollMemory } from "./scroll-memory";
import { PRODUCT_NAME } from "../lib/brand";
import { useAdminAccess } from "./admin-access";

const items: Array<{ href: string; label: string; icon: IconName }> = [
  { href: "/app", label: "Inicio", icon: "home" },
  { href: "/billing", label: "Facturación", icon: "billing" },
  { href: "/settings", label: "Configuración", icon: "settings" },
  { href: "/account", label: "Cuenta", icon: "user" },
];

const adminItem = { href: "/admin", label: "Administración", icon: "building" as const };

export const sectionLabel = (path: string) => [...items, adminItem].find((item) => item.href === path)?.label;

const InsideShell = createContext(false);

/** Draws the panel around a page. Inside another one it only draws its content, so a page that wraps itself works in both places. */
export function AppShell({ children }: { children: ReactNode }) {
  if (use(InsideShell)) return children;
  return <InsideShell value={true}><Shell>{children}</Shell></InsideShell>;
}

/** True once ``waiting`` has lasted long enough to be noticed. */
function useLate(waiting: boolean) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setLate(true), 100);
    return () => { clearTimeout(timer); setLate(false); };
  }, [waiting]);
  return waiting && late;
}

function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { user, signOut } = useAuth();
  // Open only for the page where it was opened: the shell stays when the page changes.
  const [menuOpenAt, setMenuOpenAt] = useState<string>();
  const menuOpen = menuOpenAt === pathname;
  const adminAccess = useAdminAccess(0, pathname);
  const navigation = adminAccess?.status === "allowed" ? [...items, adminItem] : items;
  // The clicked section until the navigation ends, wherever it ends. Then it is the current page again.
  const [section, setSection] = useOptimistic(pathname);
  const opening = section !== pathname;
  const late = useLate(opening);
  const content = useRef<HTMLElement>(null);
  useScrollMemory(content, pathname, opening);

  // Every link of the panel, also those inside a page. Next.js has already taken the plain clicks.
  function onClick(event: MouseEvent) {
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    if (!link || !event.defaultPrevented) return;
    setMenuOpenAt(undefined);
    const to = new URL(link.href).pathname;
    // In the same event as the navigation, so React keeps it exactly as long.
    if (navigation.some((item) => item.href === to)) startTransition(() => setSection(to));
  }

  const initials = user?.name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase() ?? "";
  const label = sectionLabel(section);
  return <div className={styles.app} onClick={onClick}>
    <aside className={`${styles.sidebar} ${menuOpen ? styles.sidebarOpen : ""}`}>
      <Link className={styles.brand} href="/app"><span aria-hidden="true">{PRODUCT_NAME.slice(0, 1)}</span>{PRODUCT_NAME}</Link>
      <nav id="main-navigation" aria-label="Navegación principal">
        <p className={styles.navLabel}>Menú</p>
        {navigation.map((item) => <Link key={item.href} className={section === item.href ? styles.active : ""} aria-current={section === item.href ? "page" : undefined} href={item.href}><Icon name={item.icon} />{item.label}</Link>)}
      </nav>
      <div className={styles.user}>{user && <>
        <Link href="/account" className={styles.avatar} aria-label="Abrir cuenta">{initials}</Link>
        <div><strong>{user.name}</strong><small>{user.email}</small></div>
        <button type="button" className={styles.iconButton} onClick={() => void signOut()} aria-label="Cerrar sesión" title="Cerrar sesión"><Icon name="logout" /></button>
      </>}</div>
    </aside>
    {menuOpen && <button type="button" className={styles.backdrop} aria-label="Cerrar menú" onClick={() => setMenuOpenAt(undefined)} />}
    <div className={styles.main}>
      <header className={styles.header}>
        <button className={styles.menuButton} type="button" onClick={() => setMenuOpenAt(menuOpen ? undefined : pathname)} aria-expanded={menuOpen} aria-controls="main-navigation" aria-label="Abrir menú"><Icon name="menu" /></button>
        <p className={styles.crumb}><span>{PRODUCT_NAME}</span>{label && <><i aria-hidden="true">/</i><strong>{label}</strong></>}</p>
        {user && <span className={styles.session}><span className={styles.statusDot} />Sesión activa</span>}
      </header>
      <main ref={content} className={styles.content}>
        {late && <SectionLoading label={label} />}
        {/* Hidden, not removed: a click back on the current section finds it as it was. */}
        <div hidden={late}>{children}</div>
      </main>
    </div>
  </div>;
}
