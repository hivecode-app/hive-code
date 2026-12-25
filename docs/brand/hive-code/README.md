# Hive Code: the logo

"A letter inside a cell": the H of Hive, carved out of one cell of a honeycomb. The owner chose it, in the app's blue, on 07/11/2026.

| File | What |
|---|---|
| `mark-light.svg` / `.png` | The mark alone, `#1F6FEB`, for a light background |
| `mark-dark.svg` / `.png` | The mark alone, `#7AAEFF`, for a dark background |
| `logo-light.svg` / `.png` | The mark and the name (Heebo 700, converted to outlines), for a light background |
| `logo-dark.svg` / `.png` | The mark and the name, for a dark background |
| `app-icon.svg` / `.png` | The icon: a white mark on a blue square |
| `github-avatar.png` | A GitHub avatar, 500×500. GitHub rounds the corners itself |

**There is one source:** the shape is defined in `packages/app/tool/make_icons.mjs`, which generates the icon for Android (adaptive, including monochrome), web, favicon and PWA. `make_brand.mjs` generates the files here from the same definition. Change the shape only there, and run both:

```
node packages/app/tool/make_icons.mjs
npm i --no-save opentype.js && node docs/brand/hive-code/make_brand.mjs
```

At the top of a README on GitHub, switching by dark mode:

```html
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/hive-code/logo-dark.svg">
  <img alt="Hive Code" src="docs/brand/hive-code/logo-light.svg" height="48">
</picture>
```
