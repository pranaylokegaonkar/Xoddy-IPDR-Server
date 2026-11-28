---
name: Generated integer validation
description: OpenAPI integer fields still need explicit whole-number validation with this project's Orval output.
---

Do not assume an OpenAPI `integer` becomes a whole-number check in the generated Zod schemas.

**Why:** The project's generator emits bounded `z.number()` for integer fields without `.int()`. Minimum/maximum checks reject out-of-range values but still allow fractions.

**How to apply:** Preserve explicit `Number.isInteger` checks at the server boundary for ports, identifiers and pagination. Test the full request-validation path rather than treating generated-schema acceptance as proof of valid integer input. Regenerate schemas normally; do not patch generated files.
