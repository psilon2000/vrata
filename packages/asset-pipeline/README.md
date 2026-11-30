# asset-pipeline

Validation and optimization tooling for web/XR content.

Scene Bundle validation accepts an optional `templateContract` and exact
`sceneVersion`. This adds required surface, aspect-ratio, and seat-policy checks
without imposing template aspect ratios on legacy bundles. Optional media
surface pixel dimensions must be provided as a bounded integer pair; physical
dimensions remain independent unless a template contract defines an aspect
ratio requirement.

`pnpm validate:avatars` checks the published catalog in release mode. All ten
stable preset IDs must bind to recipes, local GLBs and decodable WebP previews.
Budgets come from the selected scene or named preset within a shared GLB;
unselected nodes and unused materials do not count. The validator checks the
embedded glTF buffers, hand and face geometry bindings, the `idle` clip and
shared skin hierarchy, rest transforms and inverse bind matrices.

For older catalogs, run the CLI with `--avatar-catalog <path> --avatar-recipes
<path>` without `--avatar-release`. Procedural presets without a model retain
the metadata-only checks and do not need the old placeholder asset files.
