import { Icon } from "../components/icons";
import styles from "../product.module.css";

export default function SettingsPage() {
  return <section className={styles.content}>
    <header><p className={styles.eyebrow}>Configuración</p><h1>Espacio de trabajo</h1><p className={styles.lead}>Ajustes comunes que cualquier producto puede necesitar.</p></header>
    <div className={styles.empty}>
      <div><Icon name="settings" size={22} /></div>
      <h2>Aún no hay ajustes</h2>
      <p>Añade aquí preferencias e integraciones del producto cuando tu SaaS los necesite. Edita <code>app/settings/page.tsx</code>.</p>
    </div>
  </section>;
}
