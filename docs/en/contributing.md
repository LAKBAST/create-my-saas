# Contributing

Thanks for wanting to improve create-my-saas. The repository is public and
accepts contributions through pull requests against `main`: fork it, work on a
branch and open the PR from it. By contributing you agree that your code is
distributed under the project's [MIT license](../../LICENSE).

This repository is create-my-saas Community. create-my-saas Pro is a separate
commercial product, with additional modules available from the
[LAKBAST Store](https://tienda.lakbast.com/store); what you contribute here
stays MIT and is part of Community.

## Before you start

- **Bugs and proposals**: open an [issue](https://github.com/LAKBAST/create-my-saas/issues/new/choose)
  with the matching template. Check first whether a similar one already exists.
- **Large changes**: a new template, a new capability or a change to the HTTP
  contract need an issue first to agree on the approach before writing code.
- **Security**: do not disclose vulnerabilities in an issue. Use
  *Security → Report a vulnerability* in the repository to report privately.
- **Project direction**: the [Community vision](./project.md) explains what the
  project aims for and what is out of scope.

## What fits

- Fixes and improvements to the CLI (`packages/cli`), the templates
  (`templates/`), the extensions (`extensions/`) and the documentation (`docs/`).
- New templates, as long as they are self-contained: each one declares its
  manifest, its capabilities and its compatibility, and extends the tests. See
  [template manifests](./template-manifests.md).
- Behaviour changes that keep the templates equivalent. FastAPI defines the
  reference HTTP contract; if you change an endpoint, apply the change to the
  other affected backends and frontends and update
  [template parity](./template-parity.md) and
  [the API contract](./api-contract.md).

Secrets, real `.env` files, generated artifacts (`node_modules`, `dist`,
caches) and dependencies on private registries or services are not accepted.
CI checks this with `npm run audit:public`.

## Setting up your environment

1. Fork the repository and clone it.
2. Install Node.js 24. The `cli` checks do not need any dependencies installed.
3. To work on a template, follow the README in its folder: each starter has its
   own dependencies, package manager and checks.

## Checks before the PR

From the root, run the full CI verification, including the matrix that the
remote workflows select according to changed files:

```sh
npm run ci:local
```

You need Bash, Node.js 24, pnpm 11, Python 3.13 (managed by uv if necessary),
uv and running Docker. For Playwright, install the system dependencies first
(`pnpm install --frozen-lockfile` and `pnpm exec playwright install-deps chromium`
on Linux). The script installs locked dependencies and Chromium. The first run
requires access to package and image registries.

You can run one part with `npm run ci:local -- <part>`:

| Part | Checks |
| --- | --- |
| `cli` | Public repository audit, manifests and generator tests. |
| `generated`, `static-site`, `billing` | Generation, metadata, proxy and Billing extension build. |
| `fastapi`, `nestjs`, `fastify` | Migrations, PostgreSQL/Redis integration and backend tests; types and lint as in CI. |
| `astro`, `nextjs`, `react-router` | Types, lint and build as in CI. |
| `images` | Builds the final image of each template and, for backends, the migration image. `CI_LOCAL_TEMPLATE=backend/nestjs` limits the part to one template. |
| `http`, `browser` | All nine generated-project combinations from the workflow, using the HTTP contract or headless Playwright. |
| `models` | Four product-model contracts and their demo accounts. |
| `docs`, `package` | Documentation website build and package inspection with `npm pack --dry-run`. |

For example, `npm run ci:local -- fastapi` checks FastAPI without installing
frontends. The matrices come from `.github/scripts/affected-jobs.mjs` and
`.github/scripts/affected-product-models.mjs`. Each integration job gets fresh
PostgreSQL and Redis containers, with Docker-assigned loopback ports. They are
removed on exit, including on failure or interruption, together with images
pulled by the script. Existing images and dependency caches are preserved.
Playwright runs without opening windows or producing screenshots, videos or
traces. The command returns a nonzero exit code when a check fails and prints
its elapsed time.

On Windows, use WSL with Docker available. Two CLI tests that create symlinks
may fail with `EPERM` on native Windows.

See [development and checks](./development.md) for more about the
generated-project matrix.

## Branches, commits and pull requests

- Create the branch from `main` with a prefix that states the type:
  `fix/`, `feat/`, `docs/` or `chore/`.
- Write commits in Spanish with a
  [Conventional Commits](https://www.conventionalcommits.org/) prefix and an
  imperative description, for example `fix: Corregir la recuperación de
  contraseña en Astro`. Explain the reason for the change in the body.
- A PR solves one thing only. Fill in the PR template: what changes, why and
  how you tested it.
- If the change is visible to people using the CLI or the generated projects,
  add an entry under `[Unreleased]` in [`CHANGELOG.md`](../../CHANGELOG.md).
- The website documentation comes from `docs/`. Always edit `docs/*.md` and
  its English translation in `docs/en/*.md`, never the copies in
  `website/.generated/`, which are generated at build time. The website does not
  build if any page is missing its translation.
- The website shows the documentation of each published version, taken from its
  tag: fetch the tags with `git fetch --tags` before building it. Your changes
  appear under `/next/`, as “Unreleased”, and move to the root with the next version.
  To fix a typo in a published version, open a PR that only changes documentation
  pages: once merged, the maintainers can
  [publish it right away](./releasing.md#fixing-the-published-documentation).
- On your first PR, CI waits for a team member to approve it before running.

## Releases

Versions are published by the maintainers following
[the release procedure](./releasing.md). Do not change `version` in the
`package.json` files within a PR.
