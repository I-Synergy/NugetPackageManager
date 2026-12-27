# Vendored themes (hugo-docs)

The theme folder below is vendored into the `hugo-docs` template as plain files.

| Folder | Theme name (`theme.toml`) | Upstream repository | Version / commit |
|---|---|---|---|
| `hugo-book/` | Book | https://github.com/alex-shpak/hugo-book (`theme.toml` homepage; `go.mod` module) | `2687e34ac095411f0517d97f9ca2cc841d664b29` (2025-10-20, 1 commit after v13) |

Provenance: these themes are copied into the template as plain files. This file is the record of their version.

- Source URLs are the ones stated in the copy itself (see the table).
- The commits were found on 2026-12-21 by comparing the git blob of every vendored file with every commit upstream. Exactly one commit has the highest number of equal files, and no file of that commit is missing from the copy. The remaining files are the local modifications below.
- Changes made to a vendored theme are local modifications. Record them in this file.
  - `hugo-book/.github/workflows/deploy.yml`, `main.yml`: actions pinned to a commit SHA.
- When re-vendoring or upgrading, record the upstream tag or commit SHA and the date here, and keep the upstream `LICENSE` with the copy.
