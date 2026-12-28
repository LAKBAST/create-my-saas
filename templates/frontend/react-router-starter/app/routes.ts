import { index, layout, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("login", "routes/login.tsx"),
  route("register", "routes/register.tsx"),
  route("forgot-password", "routes/forgot-password.tsx"),
  route("reset-password", "routes/reset-password.tsx"),
  route("verify-email", "routes/verify-email.tsx"),
  route("auth/oauth/callback", "routes/oauth-callback.tsx"),
  layout("routes/panel.tsx", [
    route("app", "routes/app.tsx"),
    route("account", "routes/account.tsx"),
    route("billing", "routes/billing.tsx"),
    route("settings", "routes/settings.tsx"),
    route("admin", "routes/admin.tsx"),
  ]),
  route("api/admin/*", "routes/admin-proxy.ts"),
  route("robots.txt", "routes/robots.txt.ts"),
  route("sitemap.xml", "routes/sitemap.xml.ts"),
  route("auth/*", "routes/auth-proxy.ts"),
  route("users/*", "routes/users-proxy.ts"),
  route("workspaces/*", "routes/workspaces-proxy.ts"),
  route("organizations/*", "routes/organizations-proxy.ts"),
  route("billing/*", "routes/billing-proxy.ts"),
] satisfies RouteConfig;
