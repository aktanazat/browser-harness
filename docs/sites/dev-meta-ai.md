---
name: Meta Developer Portal
hosts: dev.meta.ai
---
# Meta Developer Portal

`dev.meta.ai` is a slow React console that frequently keeps long-lived background requests open during client-side navigation.

## Navigation & reads
- If `goto` or `open` hits a timeout (`effect: "possibly_effected"`), run `extract` or `snapshot` on the tab before retrying `goto` — the destination view has often already rendered in the DOM while background requests stayed open.
- Prefer `wait(selector=...)` or `wait(text=...)` over `wait(quiet=true)` when waiting on dashboard routes.
