# Vendored themes (hugo-blog)

The theme folders below are vendored into the `hugo-blog` template. The `.gitmodules` file in `hugo-blog/` declares PaperMod as a submodule at `themes/PaperMod`, but the committed copy is plain files, not a submodule gitlink.

| Folder | Theme name (`theme.toml`) | Upstream repository | Version / commit |
|---|---|---|---|
| `PaperMod/` | PaperMod | https://github.com/adityatelange/hugo-PaperMod (`.gitmodules` URL; `theme.toml` homepage) | `1cf53273c3ba58f0593ecb7c2befe11274f51a4e` (2025-10-26, 53 commits after v8.0) |
| `codemaster/` | Coder | https://github.com/luizdepra/hugo-coder (`theme.toml` homepage) | `ca2bcb100a87479b99e9442422e84eb15c41eff2` (2020-10-16, 180 commits after v1.0) |

- The folder name `codemaster` does not match the theme name `Coder`. The copy is upstream code with the local modifications listed below, not a separate fork.

Provenance: these themes are copied into the template as plain files. This file is the record of their version.

- Source URLs are the ones stated in the copy itself (see the table).
- The commits were found on 2026-12-21 by comparing the git blob of every vendored file with every commit upstream. Exactly one commit has the highest number of equal files, and no file of that commit is missing from the copy. The remaining files are the local modifications below.
- Changes made to a vendored theme are local modifications. Record them in this file.
  - `PaperMod/.github/workflows/gh-pages.yml`: write permissions only on the deploy job, HTTPS-only download of Hugo, actions pinned to a commit SHA.
  - `PaperMod/i18n/uz.yaml`, `PaperMod/i18n/zh-tw.yaml`: line endings only.
  - `codemaster/layouts/partials/posts/math.html`: `polyfill.io` script removed, MathJax pinned to 3.2.2 with SRI.
  - `codemaster/layouts/_default/baseof.html`: Twemoji loaded from the pinned `@twemoji/api` 17.0.3 package with SRI, instead of a floating URL on another CDN.
  - `codemaster/Makefile`: the `clean` and `release` targets delete only generated folders.
- `codemaster/layouts/partials/posts/utterances.html` loads `https://utteranc.es/client.js` without SRI. The service publishes no versioned file, so a fixed hash would break comments at its next release. It loads only when `utterances.repo` is configured.
- When re-vendoring or upgrading, record the upstream tag or commit SHA and the date here, and keep the upstream `LICENSE` with the copy.
