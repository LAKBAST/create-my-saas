import { useNavigationType } from "react-router";
import styles from "./section-loading.module.css";

type Shape = "page" | "panel" | "lines";

/** Grey outline of what is coming: a whole page with its title, one panel, or the lines inside a panel. */
export function Skeleton({ shape = "panel" }: { shape?: Shape }) {
  return <div className={styles.skeleton} role="status">
    <span className={styles.label}>Cargando…</span>
    {shape === "page" && <><div className={styles.title} /><div className={styles.line} /></>}
    <div className={`${styles.lines} ${shape === "lines" ? "" : styles.panel}`}><div /><div /><div /></div>
  </div>;
}

/**
 * What a section draws until its first data arrives. After reloading or going back it also keeps the
 * page tall: otherwise <ScrollRestoration> would have nowhere to scroll and the position would be lost.
 */
export function SectionLoading({ shape }: { shape?: Shape }) {
  const restoring = useNavigationType() === "POP";
  return <div className={restoring ? styles.tall : undefined}><div className={styles.sticky}><Skeleton shape={shape} /></div></div>;
}
