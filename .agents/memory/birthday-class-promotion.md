---
name: Birthday class promotion
description: User-chosen policy for moving children up a class as they age, and why it runs on requests as well as cron.
---

Children move up automatically on their birthday (user's choice on 2026-11-09, over admin-only or a fixed promotion date). Only children older than their current class move; a child deliberately placed in an older class is left until they outgrow it. Same service slot is preferred.

**Why:** classes were chosen only at registration, so children stayed in their old class after birthdays (16 of 106 in production when found).

**How to apply:** ages are counted on the Africa/Lagos calendar day. Production is autoscale, so a midnight cron alone can be missed while instances sleep. The once-per-day catch-up on startup and on the first request is load-bearing; do not remove it. Never place the age-out routes after `/children/:id`, which swallows them with a 400.
