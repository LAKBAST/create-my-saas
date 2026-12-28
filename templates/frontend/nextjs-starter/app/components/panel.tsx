"use client";

import { usePathname, useSelectedLayoutSegment } from "next/navigation";
import type { ReactNode } from "react";
import { AppShell, sectionLabel } from "./app-shell";
import { SectionLoading } from "./loading";
import { ProtectedPage } from "./protected-page";

// The folders of `app/` that share one panel, with every page below them. It stays mounted between
// them, so their pages need neither ProtectedPage nor AppShell. Add the folders of your product here.
const sections = ["app", "billing", "settings", "account", "admin"];

export function Panel({ children }: { children: ReactNode }) {
  const section = useSelectedLayoutSegment();
  const pathname = usePathname();
  if (!section || !sections.includes(section)) return children;
  return <AppShell><ProtectedPage fallback={<SectionLoading label={sectionLabel(pathname)} />}>{children}</ProtectedPage></AppShell>;
}
