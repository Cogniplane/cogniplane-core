# Keep one account lifecycle across sign-in methods

Planned for [M1A](../v2/m1a.md). [D13](../decisions.md#d13-local-accounts-are-the-only-sign-in-redis-with-jwt)
records the cost of separate account lifecycles for local and external sign-in.
Keep account status, session revocation and recovery common to all methods.
Keep one organization per account and one current assignment per email across
an installation. This simplifies email-first sign-in at the cost of requiring
a separate address to participate in a different organization on that installation.

A person's historical work keeps its original author even when another person
receives their former address. Platform administration is a separate assignment
with explicit installation operations. It creates no second membership.
