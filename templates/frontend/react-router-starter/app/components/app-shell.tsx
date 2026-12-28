import { createContext, useContext, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate, useNavigation, useNavigationType } from "react-router";
import { useAuth } from "../lib/auth-context";
import { PRODUCT_NAME } from "../lib/brand";
import styles from "./app-shell.module.css";
import { Icon, type IconName } from "./icons";
import { useAdminAccess } from "./admin-access";
import { Skeleton } from "./section-loading";

const items: Array<{ href: string; label: string; icon: IconName }> = [
  { href: "/app", label: "Inicio", icon: "home" },
  { href: "/billing", label: "Facturación", icon: "billing" },
  { href: "/settings", label: "Configuración", icon: "settings" },
  { href: "/account", label: "Cuenta", icon: "user" },
];
const adminItem = { href: "/admin", label: "Administración", icon: "building" as const };

const InsideShell = createContext(false);

/** Frame of the private pages. Inside another AppShell it only draws its content, so a page may bring its own. */
export function AppShell({ children }: { children: ReactNode }) {
  return useContext(InsideShell) ? <>{children}</> : <InsideShell value={true}><Shell>{children}</Shell></InsideShell>;
}

function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();
  // Where the last click goes, until its section is ready to be drawn.
  const target = useNavigation().location ?? location;
  const leaving = target.pathname !== location.pathname;
  const restored = useNavigationType() === "POP";
  const { signOut, user } = useAuth();
  const navigate = useNavigate();
  // The menu belongs to the visit in which it was opened: following any link closes it.
  const [menuVisit, setMenuVisit] = useState<string>();
  const menuOpen = menuVisit === target.key;
  const adminAccess = useAdminAccess(0, location.pathname);
  const navigation = adminAccess?.status === "allowed" ? [...items, adminItem] : items;
  const initials = user?.name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase() ?? "";
  const current = [...items, adminItem].find((item) => item.href === target.pathname);

  async function logout() {
    await signOut();
    navigate("/login", { replace: true });
  }

  return <div className={styles.app}>
    <aside className={`${styles.sidebar} ${menuOpen ? styles.sidebarOpen : ""}`}>
      <Link className={styles.brand} to="/app"><span aria-hidden="true">{PRODUCT_NAME.slice(0, 1)}</span>{PRODUCT_NAME}</Link>
      <nav id="main-navigation" aria-label="Navegación principal">
        <p className={styles.navLabel}>Menú</p>
        {navigation.map((item) => <NavLink key={item.href} end prefetch="intent" className={({ isActive, isPending }) => (leaving ? isPending : isActive) ? styles.active : ""} to={item.href}><Icon name={item.icon} />{item.label}</NavLink>)}
      </nav>
      {user && <div className={styles.user}>
        <Link to="/account" className={styles.avatar} aria-label="Abrir cuenta">{initials}</Link>
        <div><strong>{user.name}</strong><small>{user.email}</small></div>
        <button type="button" className={styles.iconButton} onClick={() => void logout()} aria-label="Cerrar sesión" title="Cerrar sesión"><Icon name="logout" /></button>
      </div>}
    </aside>
    {menuOpen && <button type="button" className={styles.backdrop} aria-label="Cerrar menú" onClick={() => setMenuVisit(undefined)} />}
    <div className={styles.main}>
      <header className={styles.header}>
        <button className={styles.menuButton} type="button" onClick={() => setMenuVisit(menuOpen ? undefined : target.key)} aria-expanded={menuOpen} aria-controls="main-navigation" aria-label="Abrir menú"><Icon name="menu" /></button>
        <p className={styles.crumb}><span>{PRODUCT_NAME}</span>{current && <><i aria-hidden="true">/</i><strong>{current.label}</strong></>}</p>
        {user && <span className={styles.session}><span className={styles.statusDot} />Sesión activa</span>}
      </header>
      <main className={`${styles.content} ${restored ? styles.restored : ""}`}>
        <div className={leaving ? styles.leaving : undefined}>{children}</div>
        {leaving && <div className={styles.arriving}><Skeleton shape="page" /></div>}
      </main>
    </div>
  </div>;
}
