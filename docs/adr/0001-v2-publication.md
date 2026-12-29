# Authorize the published result separately from the inputs

Planned for [M1B](../v2/m1b.md). Today a reader of a restricted result needs
access to its inputs under [D20](../decisions.md#d20-dataset-storage-catalog-and-enterprise-output-access)
and the [restricted dataset rules](../architecture/applications.md).
Giving an executive access to individual transactions to read a single total
would undermine the purpose of the summary.

Keep the existing release and run records. Give the reader a separate, reviewed
publication tied to an exact release, output definition and audience. Keep the
cost of separate publication review, history and withdrawal so an application
can publish a summary without giving readers its source rights. The original
checks still apply to the underlying application, run and dataset routes.
