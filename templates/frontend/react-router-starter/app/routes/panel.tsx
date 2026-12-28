import { Outlet } from "react-router";
import { AppShell } from "../components/app-shell";
import { ProtectedRoute } from "../components/protected-route";
import { SectionLoading } from "../components/section-loading";

// Frame shared by the private sections. It stays mounted while <Outlet> changes from one to another.
export default function Panel() {
  return <AppShell><ProtectedRoute fallback={<SectionLoading shape="page" />}><Outlet /></ProtectedRoute></AppShell>;
}
