# Prism — Logos & Icons

> The [desktop icon master](prism-logo.svg) is separate from the [web and download-page mark](../../apps/web/public/favicon.svg). See the [brand guide](../../BRAND.md).

## Files

| Path | Purpose |
|---|---|
| `prism-logo.svg` | Master vector source (1024×1024 viewBox). Edit this, regenerate everything else. |
| `../../src-tauri/icons/` | Legacy generated icons in the desktop archive. |

## Design intent

A geometric, app-store-readable mark that says **"refract"** without literal science-class imagery.

- **Rounded dark backdrop** (deep navy → indigo) — the prism housing, also a stable
  surface for macOS rounded-corner masks and Windows taskbar tiles.
- **White equilateral triangle** — the prism itself. Stroked, semi-transparent fill so
  the spectrum beams visually pass *through* it.
- **One white incident beam** entering from the upper-left.
- **Five spectrum beams** fanning out to the right:
  `#A855F7` (violet) → `#3B82F6` (blue) → `#10B981` (green) → `#F59E0B` (amber) → `#EF4444` (red).
  Slightly muted, not neon — readable at 16×16.
- **Glowing dots** at the tip of each spectrum beam give 32×32 a recognizable silhouette.

Constraints respected:

- 1024×1024 square viewBox, safe area ~10% on all sides.
- Survives down-scaling to 16×16 (single dominant shape + colored dots).
- Self-drawn, no third-party logo or font dependency.

The archived desktop build retains the icon-generation instructions. See [desktop recovery](../../docs/DESKTOP-ARCHIVE.md).
