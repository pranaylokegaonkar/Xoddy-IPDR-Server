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

**How to apply:** Keep the privileged interface narrowly scoped and independent
of service-writable settings. Preserve root-controlled Nginx setup, explicit
apply/disable confirmation and recovery after uncertain outcomes. Never weaken
the opt-in boundary merely to make a preview status appear ready. Upload private
keys, whether uploaded or pasted as PEM, only through HTTPS or a local SSH tunnel;
do not accept public HTTP entry as a bootstrap shortcut. Do not automatically issue certificates, change DNS,
enable HSTS or push/deploy configuration as part of saving settings.
