---
name: SSL domain activation boundary
description: Why saved SSL settings must remain separate from privileged Ubuntu Nginx activation.
---

SSL/domain settings are desired configuration, not permission to immediately
redirect users. Saving validates the certificate and key; activation is a
separate explicitly confirmed operation against a reviewed saved revision.
Ubuntu activation requires an explicit root-controlled opt-in and preserves
the existing application's HTTP/API locations.

**Why:** This installation is a separately operated Ubuntu server, not a Replit
deployment. Replacing unknown virtual hosts or redirecting an administrator's
current IP session can cause lockout. Preview must not claim to activate that
server, and an unprivileged web process must not gain general root commands.
The user confirmed that the reviewed, per-server HTTPS setup worked. Simplify
onboarding without removing explicit root opt-in or taking over existing sites.

**How to apply:** Keep the privileged interface narrowly scoped and independent
of service-writable settings. Preserve root-controlled Nginx setup, explicit
apply/disable confirmation and recovery after uncertain outcomes. Never weaken
the opt-in boundary merely to make a preview status appear ready. Do not automatically issue certificates, change DNS,
enable HSTS or push/deploy configuration as part of saving settings.

Certificate upload and pasted PEM are allowed over public HTTP by the user's
explicit instruction, after the unencrypted-private-key risk was explained.
Keep a non-blocking warning; do not reintroduce the HTTPS-only restriction
without the user's agreement.

**Why:** The user explicitly said "remove this condition" after reviewing the
HTTP exposure risk. This changes transport policy only, not the separate
privileged activation boundary or administrator authorization.

**How to apply:** Keep certificate/key matching, size limits, safe storage,
same-origin checks and administrator-only access. Recommend HTTPS or an SSH
tunnel without blocking certificate entry over HTTP.
