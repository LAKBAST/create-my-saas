import type { Organization, BillingConfiguration, BillingSubscription, BillingRedirect } from "./api-contract";
import { ApiError, getAccessToken, refreshAccessToken, request, setStatus } from "./auth";
import { bootstrapWorkspace } from "./workspaces";
import { formatBillingPrice } from "./billing-price";

// NestJS serves billing under /organizations/{id}/billing and FastAPI under
// /billing/organizations/{id}. The first request finds out which one answers
// (concurrent ones wait for it), so later requests skip the failing 404.
type BillingRoutes = "nest" | "fastapi";
let billingRoutes: Promise<BillingRoutes | undefined> | undefined;

async function billingRequest<T>(organizationId: string, suffix: "subscription" | "configuration" | "checkout" | "portal", token: string, body?: unknown): Promise<T> {
  const options: Omit<RequestInit, "body"> & { body?: unknown; token?: string | null } = { method: suffix === "subscription" || suffix === "configuration" ? "GET" : "POST", token, ...(body === undefined ? {} : { body }) };
  const paths: Record<BillingRoutes, string> = {
    nest: `/organizations/${organizationId}/billing/${suffix}`,
    fastapi: `/billing/organizations/${organizationId}${suffix === "subscription" ? "" : `/${suffix}`}`,
  };
  // Claim detection synchronously; awaiting undefined lets concurrent callers race.
  while (billingRoutes) {
    const known = await billingRoutes;
    if (known) return request<T>(paths[known], options);
  }
  let settle: (routes: BillingRoutes | undefined) => void = () => undefined;
  billingRoutes = new Promise((resolve) => { settle = resolve; });
  try {
    const result = await request<T>(paths.nest, options);
    settle("nest");
    return result;
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status !== 404) { billingRoutes = undefined; settle(undefined); throw cause; }
    try {
      const result = await request<T>(paths.fastapi, options);
      settle("fastapi");
      return result;
    } catch (error) { billingRoutes = undefined; settle(undefined); throw error; }
  }
}

async function withFreshToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
  const token = getAccessToken() ?? await refreshAccessToken();
  try {
    return await operation(token);
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status !== 401) throw cause;
    const latest = getAccessToken();
    const refreshed = latest && latest !== token ? latest : await refreshAccessToken();
    return operation(refreshed);
  }
}

function billingStatus(message: string, error = false) { setStatus(document.querySelector("[data-billing-status]"), message, error); }

const statusLabels: Record<string, { label: string; tone: string }> = {
  active: { label: "Activa", tone: "badge-success" },
  trialing: { label: "En prueba", tone: "badge-accent" },
  past_due: { label: "Pago pendiente", tone: "badge-warning" },
  unpaid: { label: "Impagada", tone: "badge-danger" },
  canceled: { label: "Cancelada", tone: "badge-danger" },
  incomplete: { label: "Incompleta", tone: "badge-warning" },
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function renderBilling(summary: HTMLElement, plans: HTMLElement, configuration: BillingConfiguration, subscription: BillingSubscription, organizationId: string, personal = false) {
  summary.replaceChildren(); plans.replaceChildren();
  const renewal = subscription.currentPeriodEnd ? new Intl.DateTimeFormat("es-ES", { dateStyle: "long" }).format(new Date(subscription.currentPeriodEnd)) : null;
  const status = statusLabels[subscription.status] ?? { label: subscription.status, tone: "" };
  const header = element("div", "panel-header");
  const heading = element("div");
  heading.append(element("h2", "", `Plan actual: ${subscription.plan}`), element("p", "", (renewal ? `${subscription.cancelAtPeriodEnd ? "Se cancela" : "Se renueva"} el ${renewal}` : "Sin fecha de renovación") + (personal ? "" : ` · ${subscription.seats} plaza${subscription.seats === 1 ? "" : "s"}`)));
  header.append(heading, element("span", `badge ${status.tone}`, status.label));
  const rows = element("dl", "rows");
  const management = element("div");
  const portal = element("button", "btn btn-secondary btn-sm", "Gestionar suscripción"); portal.type = "button"; portal.disabled = !configuration.configured;
  portal.addEventListener("click", () => void startRedirect("portal", organizationId, portal));
  management.append(element("dt", "", "Gestión"), element("dd", "", "Cambia de plan, actualiza el método de pago o descarga facturas."), portal);
  rows.append(management);
  summary.append(header, rows); summary.hidden = false;
  document.querySelector<HTMLElement>("[data-billing-unconfigured]")!.hidden = configuration.configured;
  document.querySelector<HTMLElement>("[data-billing-plans-heading]")!.hidden = !configuration.configured;
  if (!configuration.configured) { billingStatus("Configura Stripe y los planes permitidos en el backend para habilitar Checkout."); return; }
  for (const plan of configuration.plans) {
    const current = subscription.plan === plan.name;
    const selected = new URLSearchParams(location.search).get("priceId") === plan.priceId;
    const card = element("article", current || selected ? "card featured" : "card");
    const entitlements = element("ul");
    for (const [key, limit] of Object.entries(plan.entitlements)) {
      const item = element("li");
      item.append(element("strong", "", plan.labels[key] ?? key), element("span", "", limit === null ? "Sin límite" : `${limit} incluidos`));
      entitlements.append(item);
    }
    const checkout = element("button", current ? "btn btn-secondary" : "btn btn-primary", current ? "Plan actual" : "Elegir este plan"); checkout.type = "button"; checkout.disabled = current;
    checkout.addEventListener("click", () => void startRedirect("checkout", organizationId, checkout, plan.priceId));
    card.append(element("p", "", current ? "Tu plan" : selected ? "Plan seleccionado: confirma para continuar" : "Plan"), element("h2", "", plan.name));
    if (plan.price) card.append(element("p", "", formatBillingPrice(plan.price)));
    card.append(entitlements, checkout); plans.append(card);
  }
  plans.hidden = configuration.plans.length === 0;
}

async function startRedirect(kind: "checkout" | "portal", organizationId: string, button: HTMLButtonElement, priceId?: string) {
  const current = billingGeneration;
  const originalText = button.textContent;
  button.textContent = kind === "portal" ? "Abriendo…" : "Redirigiendo…";
  button.disabled = true; billingStatus("");
  try {
    const result = await withFreshToken((token) => billingRequest<BillingRedirect>(organizationId, kind, token, kind === "checkout" ? { priceId, quantity: 1 } : undefined));
    if (current !== billingGeneration || !getAccessToken() || document.querySelector<HTMLSelectElement>("[data-billing-organization] select")?.value !== organizationId) return;
    if (result.url) { window.location.assign(result.url); return; }
    billingStatus(result.reason ?? "La facturación de Stripe todavía no está configurada.", true);
  } catch (cause) { billingStatus(cause instanceof Error ? cause.message : "No se ha podido abrir Stripe.", true); }
  finally { button.disabled = false; button.textContent = originalText; }
}

function bindCreateOrganization() {
  const panel = document.querySelector<HTMLElement>("[data-create-organization]");
  const form = panel?.querySelector<HTMLFormElement>("form");
  const input = form?.querySelector<HTMLInputElement>('input[name="name"]');
  const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!panel || !form || !input || !button) return;
  panel.hidden = false;
  if (form.dataset.bound) return;
  form.dataset.bound = "true";
  const slugify = () => input.value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 160);
  input.addEventListener("input", () => { panel.querySelector<HTMLElement>("[data-organization-slug]")!.textContent = slugify() ? `Identificador: ${slugify()}` : ""; });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = panel.querySelector("[data-create-organization-status]");
    const slug = slugify();
    if (slug.length < 3) { setStatus(status, "El nombre debe tener al menos 3 letras o números.", true); return; }
    button.disabled = true; button.textContent = "Creando…"; setStatus(status, "");
    const create = (candidate: string) => withFreshToken((token) => request<Organization>("/organizations", { method: "POST", token, body: { name: input.value.trim(), slug: candidate } }));
    try {
      const organization = await create(slug).catch((cause: unknown) => {
        if (cause instanceof ApiError && ["SLUG_ALREADY_EXISTS", "ORGANIZATION_SLUG_ALREADY_EXISTS"].includes(cause.code ?? "")) return create(`${slug.slice(0, 150)}-${Math.random().toString(36).slice(2, 7)}`);
        throw cause;
      });
      const url = new URL(window.location.href); url.searchParams.set("organizationId", organization.id); window.history.replaceState(null, "", url);
      panel.hidden = true; await bindBilling();
    } catch (cause) { setStatus(status, cause instanceof ApiError ? cause.message : "No se ha podido crear la organización.", true); }
    finally { button.disabled = false; button.textContent = "Crear organización"; }
  });
}

let billingGeneration = 0;

export function clearBillingSession() {
  billingGeneration++;
  document.querySelector("[data-billing-summary]")?.replaceChildren();
  document.querySelector("[data-billing-plans]")?.replaceChildren();
}

export async function bindBilling() {
  const current = ++billingGeneration;
  const organizationControl = document.querySelector<HTMLElement>("[data-billing-organization]");
  const select = organizationControl?.querySelector<HTMLSelectElement>("select");
  const summary = document.querySelector<HTMLElement>("[data-billing-summary]");
  const plans = document.querySelector<HTMLElement>("[data-billing-plans]");
  if (!select || !summary || !plans) return;
  try {
    const context = await withFreshToken((token) => bootstrapWorkspace(request, token, true));
    if (current !== billingGeneration || !getAccessToken()) return;
    const organizations = [...(context.personalWorkspace ? [context.personalWorkspace] : []), ...context.teams];
    select.replaceChildren();
    const personal = context.personalWorkspace;
    const create = document.querySelector<HTMLButtonElement>("[data-create-team]");
    const createPanel = document.querySelector<HTMLElement>("[data-create-organization]");
    if (createPanel) createPanel.hidden = true;
    if (create) {
      create.hidden = context.model === "individual" || organizations.length === 0;
      create.onclick = () => bindCreateOrganization();
    }
    const note = document.querySelector<HTMLElement>("[data-mixed-billing-note]");
    if (note) note.hidden = context.model !== "mixed";
    if (!context.billingSupported) { billingStatus("Este backend no incluye facturación."); return; }
    if (!organizations.length) { if (context.model !== "individual") bindCreateOrganization(); return; }
    organizations.forEach((organization) => { const option = document.createElement("option"); option.value = organization.id; option.textContent = organization.id === personal?.id ? "Personal" : organization.name; select.append(option); });
    const requestedId = new URLSearchParams(window.location.search).get("organizationId");
    if (requestedId && organizations.some((organization) => organization.id === requestedId)) select.value = requestedId;
    if (organizationControl) organizationControl.hidden = context.model === "individual" || organizations.length < 2;
    let requestGeneration = 0;
    const load = async () => {
      const generation = ++requestGeneration;
      const selectedId = select.value;
      const label = document.querySelector<HTMLElement>("[data-billing-description]");
      if (label) label.textContent = selectedId === personal?.id ? "Gestiona tu plan personal y tu suscripción." : "Elige un plan para tu equipo.";
      summary.hidden = true; plans.replaceChildren();
      document.querySelector<HTMLElement>("[data-billing-unconfigured]")!.hidden = true;
      document.querySelector<HTMLElement>("[data-billing-plans-heading]")!.hidden = true;
      billingStatus("Cargando facturación…");
      try {
        const [configuration, subscription] = await Promise.all([
          withFreshToken((token) => billingRequest<BillingConfiguration>(selectedId, "configuration", token)),
          withFreshToken((token) => billingRequest<BillingSubscription>(selectedId, "subscription", token)),
        ]);
        if (current !== billingGeneration || generation !== requestGeneration || !getAccessToken()) return;
        renderBilling(summary, plans, configuration, subscription, selectedId, selectedId === personal?.id);
        if (configuration.configured) billingStatus("");
      } catch (cause) { if (!getAccessToken() || (current === billingGeneration && generation === requestGeneration)) billingStatus(cause instanceof Error ? cause.message : "No se ha podido cargar la facturación.", true); }
    };
    select.onchange = () => void load();
    await load();
  } catch (cause) { billingStatus(cause instanceof Error ? cause.message : "No se han podido cargar las organizaciones.", true); }
}
