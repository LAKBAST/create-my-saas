# Releasing the CLI

The npm package is called `@lakbast/create-my-saas`. Up to `1.16.0` it was
published as `@soymanolo/create-my-saas`, which is now deprecated; `upgrade`
still downloads the older versions from there. The
`.github/workflows/publish.yml` workflow is triggered when a `package.json`
version without a tag reaches `main`. It runs the full verification, publishes the
package and creates the tag and the GitHub Release with the notes from its
changelog section.

## One-time setup before the first release

1. Sign in to npm with an account that owns the `lakbast` organization and
   enable 2FA.
2. Create the public package `@lakbast/create-my-saas` through the first
   manual publish. npm requires the package to exist before a trust
   relationship can be configured. Do not use the npm token in the repository
   or in GitHub Actions.
3. In npm, open **Packages → @lakbast/create-my-saas → Settings → Trusted
   Publisher** and register GitHub Actions with these values:

   | Field | Value |
   | --- | --- |
   | Organization or user | `LAKBAST` |
   | Repository | `create-my-saas` |
   | Workflow | `publish.yml` |
   | Environment | leave empty |
   | Allowed action | `npm publish` |

   This relationship uses short-lived OIDC credentials. The workflow needs
   `id-token: write` to request them, but stores no npm credentials.

4. Check that the `@lakbast` scoped package is public. The workflow runs
   `npm publish` without `--access public`; it does not turn a private package
   into a public one.

The following procedure is the bootstrap for `1.17.0`, the first version under
the `@lakbast` scope, and must not be repeated for an already published
version. The first manual publish of the scoped package is done from the root
of a clean checkout of that version:

```sh
npm login
npm publish --access public
```

Do not copy the npm token into this repository, GitHub secrets or a chat.
After that initial publish, configure the trusted publisher and create the
`v1.17.0` tag and GitHub Release. From then on, releases are automatic. Finally,
deprecate the old package:

```sh
npm deprecate @soymanolo/create-my-saas "Movido a @lakbast/create-my-saas"
```

## Creating a release

A new version is only published if the public extension contract changes or there
are real improvements to the templates or the CLI. The decision is yours: it
consists of merging the release pull request.

1. When `main` receives changes to the templates, the extensions or the CLI, the
   **Release pull request** workflow opens or updates the `chore: Release vX.Y.Z`
   PR from the `release/next` branch. It raises the version of the CLI and of each
   modified template or extension, and moves `[Unreleased]` to its changelog
   section. Changes that only affect documentation or tests do not open the PR,
   not even when the workflow is run by hand: it answers “Nothing to publish”.
   Meanwhile the new documentation is available under `/next/`, and it reaches the
   root of the website with the next version that changes the templates, the
   extensions or the CLI. A typo can be
   [fixed sooner](#fixing-the-published-documentation).
2. Review the changelog. PRs that wrote nothing under `[Unreleased]` appear with
   their title, and the PR description points them out. To improve them, edit
   `CHANGELOG.md` on `release/next`; from then on the branch is no longer updated
   automatically and later changes are listed in a comment.
3. Merge the PR once CI is green. **Publish CLI** repeats the full verification,
   publishes `@lakbast/create-my-saas` with the `latest` tag and creates the
   `vX.Y.Z` tag and the GitHub Release. There is no tag to push by hand. When it
   finishes, it publishes the website again, which takes the new version's
   documentation from the tag.

The version is a minor one if the changelog has an `### Added` section and a patch
otherwise. For a different one, run **Release pull request** from the Actions tab
and choose the level right before merging: the next change to `main` recalculates
it.

The workflow needs **Allow GitHub Actions to create and approve pull requests**
to be enabled under **Settings → Actions → General**.

If publishing fails, fix the cause and re-run the failed jobs: if the version is
already on npm, it is not published again and only what is missing is completed: the
tag, the GitHub Release and the website run.

If the version has been published but the website does not show it, run **Docs
website** from the Actions tab, on the `main` branch. It only publishes the website,
so it can be repeated.

Do not reuse or move published tags: npm does not allow replacing an existing
version. To fix a release, publish a new SemVer version.

## Fixing the published documentation

A typo in a published version is fixed without releasing another one:

1. Merge into `main` a PR that only modifies pages in `docs/`, `CONTRIBUTING.md` or
   `website/src/content/docs/`. That way the next version has the fix too.
2. In the Actions tab, run **Publish docs fix** on `main` with the number of that PR. If
   there are several, separate them with spaces in the order they were merged, for example
   `123 124`. To fix an older version, enter it as well, for example `1.16`; each version
   needs its own run.

Do not start more than two runs at once: GitHub only keeps one waiting, and the next one
cancels it. If a run shows up as cancelled, repeat it.

The workflow copies the change to the `docs-fixes/vX.Y.Z` branch of that version and
publishes the website again. It does not touch npm or the tags. It fails without
changing anything if the PR is not merged, if it modifies other files, if it adds or
removes pages, if the text of that version is different and the change does not apply,
or if the website does not build with the change, for example because it links to a
section that is not published yet. It also fails while a version is being published:
repeat it when that finishes.

**If the change does not apply**, that part of the text had already changed on `main`. If
it was in another PR that only touches pages and can be published too, run the workflow
with both. Otherwise, for the latest version, publish a patch. For an older one, correct
the text by hand on its `docs-fixes/vX.Y.Z` branch (create it from the tag if it does not
exist) and run **Docs website** on `main`. Nothing checks that branch before you push it:
if the website does not build, the previous one stays online, but nothing can be
published until you fix it.

**To undo a fix**, merge the PR that reverts it into `main` and run the workflow with the
number of that PR and the same version.

When another patch is published, the website uses its tag and the branch of the previous
patch is no longer needed. If it is another minor version, do not delete the branch:
`/vX.Y/` still uses it.

## Post-release verification

Check the published version and install the CLI without using the checkout:

```sh
npm view @lakbast/create-my-saas version
npx @lakbast/create-my-saas@latest example-saas --backend nestjs --frontend nextjs
```

The effective Trusted Publishing configuration and the package provenance are
checked on npm and in the publish output; the workflow code alone does not
confirm that this external relationship is configured.
