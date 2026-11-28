---
name: SMTP delivery uncertainty
description: Why outbound system alerts favor duplicate prevention over blind retry, and bind retained credentials to their SMTP identity.
---

Treat loss of the final SMTP acknowledgement as an unknown outcome, not an ordinary retryable network failure. Prefer a visible unconfirmed delivery to automatically sending a potential duplicate, including after a service restart.

**Why:** A server may have accepted DATA before the connection disappears. A database receipt and stable Message-ID cannot guarantee exactly-once inbox delivery; claiming otherwise or retrying every timeout would mislead operators.

**How to apply:** Retry only definite pre-submission failures or explicit temporary rejections. A failure to record SMTP acceptance locally is also unknown. Never turn mail-delivery failures into new emailed notifications.

Retain a blank password only when the SMTP host and username are unchanged; changing that identity requires a replacement password or explicit removal.

**Why:** Carrying an existing credential to a newly entered SMTP target could disclose it unintentionally.

**How to apply:** Preserve this boundary in future provider presets and settings migrations. Validate raw SMTP target text before canonicalization: URL-style hostname normalization can silently discard paths or control characters rather than reject them.
