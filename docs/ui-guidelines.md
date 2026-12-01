# UI guidelines

## Components and layout

Use the shared controls from `src/client/ui/kit.jsx`.

| Need | Component |
| --- | --- |
| Actions | `Button` for labelled actions. Give each surface one primary action. Use a secondary or ghost button for alternatives and `confirmAction` before a destructive action. |
| Icon buttons | `IconButton` with a `label` for its tooltip and accessible name. Use `size="sm"` in dense toolbars. |
| Forms and search | `Field` wraps `TextInput`, `Select` or `TextArea`. For search, wrap `TextInput` in `InputGroup` with `search-outline`. |
| Choices | `Switch` for settings, `Checkbox` for selections, `Tabs` for panes and `SegmentedControl` for form modes. |
| Overlays | `Dialog` handles focus, Escape and the scrim. Use `Menu` with `MenuItem`, `MenuSeparator` and `MenuLabel` for anchored actions. |
| Data and feedback | `.sp-tablewrap` + `.sp-table` for grids, `Badge` or `Dot` for status, `ProgressBar` or `Spinner` for work in progress. Use `Notice` for information and `toast()` for outcomes. |

- Give empty panes an `EmptyState` with a next action. Show the cause of a failure in `ErrorNote` and explain a disabled control in its tooltip.
- Arrange the workbench as server strip, view tabs, then pane. Hide inactive panes with `display: none` so scroll position and terminal state survive. At 540px and below, view tabs use narrower spacing. Below 400px it hides inactive tab labels.
- Group settings into single-column `Card` sections up to 860px wide. Use 32px buttons, 34px fields, 28px icon buttons (22px in dense toolbars), 28–32px rows and 48–52px two-line rows.

## Styles and copy

- Scope CSS under `.hb` or `.sp-portal`. The sidebar body and header action have dedicated host selectors in `src/client/ui/styles/app.css`.
- Take colours and radii from the `--sp-*` tokens and font sizes from `--sp-text-11` through `--sp-text-18`. Use 13px body text, 12px labels and `.sp-mono` for compact data. Existing literal fallbacks belong to the host bridge and legacy terminal appearance settings.
- Limit hover and focus transitions to 200ms and respect `prefers-reduced-motion`. Write UI text in Chinese, pass it through `t()` and use sentence case in English.
- `Icon` reads glyphs by name from `src/client/ui/icons.js`. See the [icon sourcing guide](./icon-pipeline.md).

## Where code goes

| Scope | Directory |
| --- | --- |
| One feature | `src/client/features/<feature>/` for components, hooks, helpers and CSS. |
| Shared controls | `src/client/ui/kit/` for primitives, surfaces and overlays. Export through `ui/kit.jsx`. |
| Client infrastructure | `src/client/state/` for shared state, `shell/` for tabs and host slots, `core/` for RPC and formatting. |
| Host and RPC | `src/host/<domain>/` for implementation, `src/host/service/` for RPC composition and `src/rpc/` for schemas and declarations. |
| Shared logic | `src/shared/` for pure code usable in both environments. Keep `node:*` imports on the host. |

Use `PascalCase.jsx` for components and `kebab-case.js` for helpers. Keep the client entry point at `src/client/index.jsx`.

## Offline preview

`npm run preview:ui` uses `preview/theme-fallback.css` or the live theme at `DSH_THEME_CSS_DIR`. Regenerate the snapshot after a host theme change and check both `body` (light) and `body[data-ds-dark-theme]` (dark). Use `?capture` for a full-height screenshot or `?bare` to hide the preview header. [Development commands](../INSTALL.md)
