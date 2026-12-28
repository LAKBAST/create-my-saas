import product from "../product.module.css";
import styles from "./loading.module.css";

/** The shape of a panel while its data arrives. */
export function PanelLoading({ text }: { text: string }) {
  return <div className={product.panel}>
    <p className="sr-only" role="status">{text}</p>
    {[0, 1, 2].map((row) => <div className={styles.row} key={row} aria-hidden="true"><i /><i /></div>)}
  </div>;
}

/** The shape of a section: while the session is checked, or when it takes a moment to open. */
export function SectionLoading({ label, text = "Cargando…" }: { label?: string; text?: string }) {
  return <section className={product.content} data-section-loading>
    <header><p className={product.eyebrow}>{label ?? "\u00a0"}</p><div className={styles.title} aria-hidden="true"><i /><i /></div></header>
    <PanelLoading text={text} />
  </section>;
}
