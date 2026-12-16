# Contributing to Convex Wearables

## Project boundary

`convex-wearables` is an independent open-source component. Its responsibilities
are to:

- evolve its provider-neutral public API and architecture;
- release changes with semantic versioning;
- maintain comprehensive automated tests; and
- provide high-quality package, reference, and migration documentation.

Consumer applications—including applications maintained by this project's core
maintainers—are integration examples and compatibility signals. Their product
roadmaps, privacy policies, deployment schedules, and adoption work are outside
the component's delivery scope and must not constrain otherwise sound component
development.

Upgrade guidance should be written for generic consumers. A consumer-specific
migration may be maintained in that consumer's own repository, but it is not a
component release requirement.

## Workspace

This repository uses npm workspaces:

- `packages/convex-wearables` is the publishable npm package; and
- `apps/web` is the Fumadocs documentation site.

Run `npm install` and the root `build`, `lint`, `typecheck`, and `test` scripts
to check the whole workspace. Use `npm run dev:web` to run the documentation
site. Package-only commands can be run with
`npm run <script> --workspace @clipin/convex-wearables`.

## Release expectations

Classify public changes with semantic versioning:

- patch: backward-compatible fixes with no new public capability;
- minor: backward-compatible APIs, providers, or additive schema capabilities;
- major: breaking API, behavior, configuration, or migration requirements.

Before publishing, run lint, type checking, tests, build, and a package dry run.
Document public behavior and upgrade requirements in the package README,
`UPGRADING.md`, and the Fumadocs site as appropriate.

### Release process

[release-please](https://github.com/googleapis/release-please) manages version
bumps, the changelog, tags, and GitHub releases. Do not bump the version by
hand.

1. Use [Conventional Commits](https://www.conventionalcommits.org/) in PR titles
   and commit messages. `fix:` gives a patch release, `feat:` a minor release,
   and `!` or a `BREAKING CHANGE:` footer a major release.
2. Put upgrade notes for unreleased changes under an `## Unreleased: <topic>`
   heading at the top of `UPGRADING.md`.
3. On each push to `main`, the Release Please workflow opens or updates a release
   PR. The PR bumps `packages/convex-wearables/package.json` and the lockfile,
   updates `packages/convex-wearables/CHANGELOG.md`, and renames each
   `## Unreleased:` heading in `UPGRADING.md` to `## Version X.Y.Z:`.
4. Merging the release PR creates the `vX.Y.Z` tag and the GitHub release.
5. Publish to npm by hand from an up-to-date `main` checkout with
   `npm run publish:package`. `prepack` builds the package first.

This repository has no CI workflow yet. Before you merge a release PR, check out
its branch and run `npm run lint`, `npm run typecheck`, `npm test`,
`npm run build`, and `npm run pack:check`. To force a specific version, add a `Release-As: <version>` footer to a commit on
`main`.

Moving the package within this GitHub repository does not change its npm
identity. If the public Convex Components Directory entry needs a new source,
documentation, or demo URL, request that metadata update from the submission
page on your Convex profile.
