# Mdlego

Offline-first Android Markdown reader (Capacitor 8 + Vite + TypeScript + Vitest).

## Layout
- `web/src/core/` — pure logic & types (`types.ts`)
- `web/src/data/` — IndexedDB, `localStorage`, file IO, native bridge
- `web/src/state/` — store & reducer
- `web/src/views/` & `web/src/styles/` — DOM views & tokenized CSS
- `tools/` — verification & build scripts; `android/` — Capacitor native shell

## Checks
- `npm run verify` — static checks, typecheck, Vitest, Vite build, CSS audit
- `npm run smoke` — headless Chrome mobile UI smoke suite
