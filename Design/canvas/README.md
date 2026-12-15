# canvas

what shall we make?

- all lowercase. as few words as possible.
- near-white paper. charcoal pixels. plenty of empty space.
- fragment mono gives the shell a clear, quiet terminal voice. scattered pixels carry the digital texture.
- small, deliberate details. seven slow particles, no trails or flashes.
- instructions appear when needed. essential connection and recovery steps stay clear.
- a mouse or touch drag gently gathers nearby pixels; releasing lets them drift back. no instructions or extra controls.
- honor reduced motion. pause animation in hidden tabs.
- the identity belongs to the shell. never restyle what people create, alter pairing codes, or lowercase code and urls.

## files

`logo-light.svg` and `logo-dark.svg` contain outlined fragment mono lettering. `mark.svg` is the scattered-pixel mark. `tokens.json` holds the palette and principles. `brand-guide.html` is the short visual guide. `canvas-brand-kit.zip` contains the active identity, source font and license.

regenerate vectors with `python build.py` (fonttools and brotli required), then browser icons with `node Web/script/build-brand-icons.mjs` from the repository root. fragment mono is self-hosted under the sil open font license; no font service is required.

the home page is a working browser screen with a rotating pairing qr. `font-preview.png` records the current typography. `exploration/selected-direction.png` is the selected visual reference.

## social previews

The share card pairs the wordmark with a fictional weather dashboard. Its cloud illustration is a generated design asset. With the Web dependencies and Chromium installed, run `node Web/script/build-social-card.mjs` from the repository root to refresh both SVG and PNG exports. Use `Web/lib/brand.ts` for the matching share title, description and alt text. Keep live screens, user data and pairing codes out of these assets.
