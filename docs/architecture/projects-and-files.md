# Projects and files

Scope: projects (roles, settings, library) and artifacts (upload, storage,
download, preview, workspace sync, PDF text, Office preview, image input). Tenant isolation and
retention are in [data](data.md).

## Projects

Projects group sessions, a file library, instructions, skills and capability
selections. Routes: `routes/projects.ts`, `project-files.ts`,
`project-members.ts`, `project-skills.ts`, `project-capabilities.ts`.

- Roles: `owner`, `editor`, `viewer` (`project_memberships`). With `visibility =
  'organization'`, every tenant member also gets `organization_role` (`viewer`
  or `editor`).
- Sharing: an owner sets `visibility` and `organization_role` with `PUT
  /projects/:projectId/sharing` (`services/project-member-store.ts`). The body
  also has `expected`: the saved access that the owner saw. The store locks the
  project row and compares it with `expected`. When they differ, it writes
  nothing and returns 409 `project_sharing_conflict`. A change that shares the
  project or changes `organization_role` while shared also needs
  `confirmAudience: true` (409 `project_audience_confirmation_required`). The
  frontend sends the access that its confirmation dialog showed. After a 409 it
  shows the saved access, and the owner must change the draft again to get a new
  confirmation (`components/project-sharing.tsx`). Audit event:
  `project_sharing_changed`.
- Members: an owner sets an explicit role with `PUT
  /projects/:projectId/members/:userId` (`{ role }`; `null` removes it). A
  member can remove their own role. When organization sharing still gives
  access after the change, the body needs `confirmRetainedRole` with that role
  (409 `project_organization_access_retained`). When no owner stays after the
  change, the body needs `confirmNoOwner: true` (409
  `project_no_owner_confirmation_required`). The store counts the owners under
  the project lock, so a member list that is older than the departure of
  another owner cannot skip the warning. After this 409 the dialog shows the
  warning, and the person confirms or cancels
  (`components/project-members.tsx`). Audit event: `project_member_changed`.
- Removal from the tenant (`DELETE /tenant/members/:userId`) deletes the
  member's explicit project roles in the same transaction, so they do not come
  back with a later membership ([roles](auth.md#roles)). A project whose only
  owner was removed becomes ownerless.
- Ownerless project (no owner who is still a tenant member): a tenant owner or
  admin lists them in Admin > Project owners (`GET /admin/projects/ownerless`)
  and makes a current member the owner (`POST
  /admin/projects/:projectId/recover-owner`, `{ userId }`; 409
  `project_has_owner` when an owner exists). Audit event:
  `project_owner_recovered` (`services/project-member-store.ts`).
- A project can be archived (`PUT /projects/:projectId/archive`) but not
  deleted; there is no delete route (`projects-delete.test.ts`).
- Check access with `requireProjectAccess` and `projectRoleSql`
  (`services/project-access.ts`). An unknown or inaccessible project returns 404
  `project_not_found`. An archived project refuses changes (409
  `project_archived`). Pass `lock: true` when a decision must not race a
  membership change.
- Settings: `approval_mode` (`organization_default`, `manual`, `automatic`;
  [effect](approvals.md)) and `agent_file_mode` (`read-only`, `create-only`,
  `read-write`), which limits the agent's project file tools
  (`services/managed-tools/project-tools.ts`).
- The library keeps file versions and folders (`project_files`,
  `project_file_versions`). `createPromptExtension` (`services/pi-durable/pi-extensions.ts`) adds project
  instructions to the model input.
- The project list (`GET /projects`) and the version history of a file
  (`GET /projects/:projectId/library/files/:fileId/versions`) return pages
  with a cursor. The sidebar, the New session and Add to project dialogs, the
  Projects page and the history panel show a Load more control while more
  pages exist. Quick jump also asks the server for matching projects when it
  has not loaded all of them. Limits and measured plans: [project
  list](data.md#project-list).
- In Trash, an owner or editor of an active project can permanently delete a
  file or draft and all its versions. Drafts that targeted a deleted file
  keep their versions and become separate drafts. The transaction records
  the file ID, name, kind, version count and IDs of detached files in
  `project_file_permanently_deleted`. It queues unused objects for
  [storage cleanup](data.md#stored-objects).
- When an owner saves or clears project instructions, the same transaction
  writes `project_instructions_changed` to the tenant audit log. The event
  records the owner, project, saved revision and SHA-256 hash of the saved text.
  The change also appears in the project's recent activity.
- Project chats differ from normal chats in state and sandbox handling
  ([runtime](runtime.md#session-types)). A project skill release is a [sensitive
  change](sensitive-changes.md#weaker-controls-and-skill-releases).

### Project chats and personal data

Other members write the input of a project chat: its history, instructions,
library files and skills. With `organization_role = 'editor'`, every tenant
member can write them. Every member who can read the project reads the replies
and tool results of the chat. So a turn in a project chat gets no personal
authority of the member who sends it (`services/personal-authority.ts`):

- no saved memories: no `memory_search`, `memory_save` or `memory_delete`, and
  no saved-memory data message ([memory](memory.md#prompt-use));
- no `read_skill_corpus`, which reads the member's own chats;
- no personal connections: no tools of an integration that has a connection
  probe (GitHub, Notion, Jira, Microsoft 365), and no proxy MCP server with a
  per-member credential ([tools](tools.md#member-credentials));
- no personal skills or personal defaults ([runtime](runtime.md#session-types)).

Organization MCP servers, tenant-enabled managed tools, project tools and
project skills stay. A personal chat keeps all of the items above.

The rule follows the session's `project_id` now, not the member's role:

- `DynamicConfigService.compileRuntimeConfig` leaves these tools and servers out
  of the runtime config of a project session. It reads no member credential and
  no connection for it. `compileProjectCatalog` offers no per-member connection.
- The MCP gateway reads the session at each call (`personalAuthorityNow`,
  `routes/mcp.ts`). For a session in a project, it refuses a per-member server
  for every method (403, `-32000`), a `memory` or `skill-corpus` managed tool
  (`-32000`), and an integration tool that uses a personal connection
  (`IntegrationRegistryService.checkToolCall`). The refusal comes before Policy
  Center, so it uses no approval. It applies also to a tool context whose
  snapshot still lists the tool: a context made before this rule, or before the
  owner moved the chat into the project.
- The runtime does not read saved memories for a project turn, and it refuses a
  `memory_save` approval card there.
- A project turn has no durable runtime state: it runs on in-memory storage
  (`isProjectSession` in `services/pi-durable/pi-durable-runtime-adapter.ts`).
  Each turn rebuilds the history from saved messages in a new runtime
  ([runtime](runtime.md#session-types)), so no earlier turn's personal data or
  tool state carries over. A personal chat that its owner moves into a project
  keeps its old `pi_durable_*` rows, but project turns do not read them, and a session cannot leave a project.

A [project schedule](runtime.md#project-schedules) runs in a project chat of
this kind, as the member who created the job. Its turns get no personal
authority either, also not that of the creator.

Authorship: the rebuilt history labels each user message as from the member
who sends the current message or from another member (`member 1`, `member 2`,
in order of first message). The server writes the label from the author id of
the saved row (`labelProjectHistory`, `services/pi-durable/project-history.ts`). It
reads no name and no label from message text. Assistant replies keep their
saved text.

Limits:

- The label does not stop the model from following text that another member
  wrote. It can still use project tools and organization connections for that
  text, within the project's approval mode and Policy Center. The boundary is
  that such text cannot reach the acting member's personal data.
- Message text can contain text that looks like a label. The server label is
  always first.
- There is no per-member or per-project consent that turns personal authority
  on in a project chat.
- History that a member saved in a personal chat before moving it into a
  project becomes visible to project members, as before.

## Artifacts

`services/artifacts/`, `routes/artifacts.ts`.

- `write_artifact` accepts an optional description of up to 1,000 characters
  and up to 12 tags of 40 characters each. It trims the description and tags
  and stores tags in lowercase. It rejects blank tags and duplicates after
  normalization. Existing artifacts have an empty description and tag list.
  When the tool sets metadata, the generation audit event records the tag count
  for supplied tags and whether a supplied description contains text. The
  artifact row holds the text of both fields.
- In the artifact browser, search matches part of a filename or description.
  The tag filter matches one whole tag. Both ignore case and can be combined.
  For example, `GET /artifacts?q=forecast&tag=finance` returns the caller's
  accessible artifacts tagged `finance` with `forecast` in the name or description.
- Upload (multipart): size limit `ARTIFACT_MAX_UPLOAD_BYTES`; declared type on
  the allowlist in `lib/allowed-mime-types.ts`; when `file-type` detects a type
  from the bytes and it differs from the declared type, 415. Content with no
  detectable signature (plain text, for example) passes on its declared type.
  Filenames are cleaned for `Content-Disposition`.
- A file over the size limit gets 413 `artifact_too_large` with fixed text. The
  route returns 400 `invalid_multipart` for a missing boundary or truncated
  body and rethrows other errors to the app error handler. Unexpected stream
  failures remain opaque 500 responses.
- Storage key: `{tenantId}/{userId}/{sessionId}/{uuidv7}{safeExtension}`, from
  `buildArtifactStorageKey` (`services/artifacts/artifact-storage-key.ts`).
  Uploads and `write_artifact` both use it. Rows written before the tenant
  segment keep `{userId}/{sessionId}/...`. Every read, download and delete uses
  the key stored on the row, so those objects need no migration.
  `ARTIFACT_STORAGE_BACKEND` is `local` or `bucket` (S3-compatible).
- Uploads, generated artifacts, project drafts and project library copies
  store their bytes before the database transaction commits. If the commit
  reply is lost, the backend checks the PostgreSQL transaction ID. It retries
  up to three times while the transaction is running. A confirmed commit
  continues the write. A confirmed rollback removes the bytes. If the outcome
  remains unknown, the request fails and the bytes stay. A later rollback
  leaves an object without a database row. Both the cleanup worker and tenant
  deletion use stored object keys, so neither can remove that object.
- Bucket requests have limits (`BUCKET_REQUEST_LIMITS`,
  `services/artifacts/artifact-storage.ts`; skill bundle storage uses the same
  client): 5 seconds to connect, 30 seconds to the response headers (for an
  upload, this includes sending the body), and 30 seconds with no data on the
  socket while a body streams. A stalled download then frees its socket.
- An upload stays `pending` until its [PII](pii.md) verdict. No download token
  is issued before the artifact is `ready`.
- One rule decides if an artifact can leave the store: chat context, runtime
  workspaces, downloads (token issue and redemption) and project library
  imports. The artifact must be `ready`, and its PII verdict must be absent,
  `scanned` or `transformed`. A `failed` scan and an unknown verdict are
  refused, because PII checks fail closed
  ([D16](../decisions.md#d16-pii-checks-fail-closed-on-provider-errors)).
  `isArtifactPiiEligible` and its list `ARTIFACT_PII_ELIGIBLE_STATUSES` are in
  `@cogniplane/shared-types` (`schemas/artifact.ts`). The backend builds its
  SQL twin `artifactPiiEligibleSql` (`services/artifacts/artifact-store.ts`)
  from the same list. The frontend (`lib/artifact-eligibility.ts`) uses the
  same function to decide which files it selects automatically, and which
  files it lets the user select, preview or download. The backend is the
  boundary: it checks each request again.
- In the artifact library, **Related files** shows the selected file's source
  and up to 25 direct derivatives per page. Select a file to follow the next
  link. Derived records appear here when a stored source link exists. The main
  library lists uploads and generated files. Uploads and `write_artifact`
  currently create files without a source link.
  `GET /artifacts/:artifactId/relationships` checks the tenant and session
  access for each file in the same query. A missing, deleted or inaccessible
  source appears as an empty source. Self-links are omitted. Each preview or
  download checks access to the selected file again.
- The artifact routes answer with `toArtifactResponse`
  (`services/artifacts/artifact-response.ts`), which names each public field.
  A field added to the stored record reaches clients only when it is added
  there.
- Download: `POST /artifacts/:artifactId/download-token` issues a short-lived
  opaque token (`ARTIFACT_DOWNLOAD_TTL_MS`). `GET /downloads/:token` is public;
  it checks the token's user, current membership and session access, then
  streams the object through the backend. A token that an owner or admin
  issued on the admin route needs the issuer's current role in place of
  session access ([admin file index](#admin-file-index)). No storage URL leaves the API. The
  token is spent and the `artifact_downloaded` event written in one
  transaction, before any byte goes out. When the event cannot be written, the
  route sends no file and the token stays usable.
- Before a turn, the artifacts that `artifactIds` in `POST /messages` selects
  are copied to `./artifacts/<name>` in the session workspace
  (`syncArtifactsToWorkspace`, `services/artifacts/artifact-workspace-sync.ts`).
  Files over `MAX_SYNC_FILE_BYTES`, and files whose copy fails, are not in the
  workspace. For those, the turn input (`services/turn-input-builder.ts`) gets
  an excerpt of readable text and PDF text, within `PER_ARTIFACT_EXCERPT_CHARS`
  and `MAX_ARTIFACT_BUDGET_CHARS`, and only metadata for other formats. A
  selected image also goes to the model as image content: [image
  input](#image-input).
- The selection is prompt context only: the agent keeps file access to every
  artifact already copied to the workspace. In a project chat the workspace
  lasts one turn, so it holds only the artifacts selected for the current turn
  ([session types](runtime.md#session-types)).
- PDF text: `ArtifactProcessor.extractArtifactText`
  (`services/artifacts/artifact-processor.ts`) runs `pdftotext`. It serves the
  turn input and `GET /artifacts/:artifactId/preview-text` (`not_a_pdf`,
  `pdf_extraction_failed`). That route and the project file version text
  preview count against the shared `resource_read` rate limit
  ([data](data.md#rate-limits-and-quotas)).
- Preview (`apps/frontend/src/lib/artifact-preview-loader.ts`): an image
  loads from a download URL. A PDF opens in the page viewer ([PDF page
  preview](#pdf-page-preview)). A DOCX or XLSX file opens in the Office
  viewer ([Office preview](#office-preview)). Other text types
  load from a download URL, up to `TEXT_PREVIEW_MAX_BYTES`
  (`apps/frontend/src/lib/artifact-preview.ts`). Over that limit, the preview
  shows no part of the file, tells the user to download it and offers the
  download. The preview modal shows a download failure in the dialog, because
  the dialog hides the page. The loader checks `fileSizeBytes` before it asks
  for a token. The read (`readTextWithinLimit`) checks `Content-Length` and
  counts the bytes, and cancels the download at the limit. The preview of a
  project file version
  (`VersionPreview`, `apps/frontend/src/components/project-files.tsx`) applies
  the same size check and the same read to the version content route.
- CSV preview: the preview modal shows a `text/csv` file as a table
  (`CsvTablePreview`, `apps/frontend/src/components/csv-table-preview.tsx`),
  for an artifact, a project file version and a skill file in the admin
  console. The parser (`parseCsvPreview`,
  `apps/frontend/src/lib/csv-preview.ts`) runs in the browser on the text that
  the caller loaded:
  - The first record is the header. A column with no header name gets the
    name "Column N".
  - The delimiter is a comma, a semicolon or a tab. `detectCsvDelimiter`
    finds it from the first records, and the user can select a different one.
  - A quoted field can hold the delimiter, a line break and a doubled quote.
    A line with no characters is not a row.
  - A row with fewer cells than the widest shown row gets empty cells, and
    the table says so.
  - A quoted field with no closing quote takes the remaining text. The table
    says that it can be wrong.
  - The table shows up to `CSV_PREVIEW_MAX_ROWS` rows and
    `CSV_PREVIEW_MAX_COLUMNS` columns, and says when it shows only a part.
  - The Text view shows the file as it is.

### PDF page preview

The preview shows the pages of a PDF as images. The backend renders them with
Poppler (`PdfPagePreviewer`, `services/artifacts/pdf-page-previewer.ts`):
`pdfinfo` reads the page count, and `pdftoppm` renders one page as a PNG image
for each request. The browser gets only images, so no PDF content runs in it.

- Routes: `GET /artifacts/:artifactId/preview-pages` returns `pageCount` and
  `previewPageCount`. `GET /artifacts/:artifactId/preview-pages/:pageNumber`
  returns one page (`image/png`; 1 is the first page). A project file version
  has the same two routes below
  `/projects/:projectId/library/files/:fileId/versions/:versionId`.
- Access: the artifact routes apply the download rule above (`getReadable`,
  then `isArtifactPiiEligible`). The project routes apply the access rule of
  the version content route (`ProjectFileStore.content`). Each route checks
  before the tool runs and again after it, so a page is not sent when access
  ends, a block lands, or the version changes (409 `project_file_changed`)
  during the render. A page preview spends no download token and writes no
  audit event, as for `preview-text`.
- Limits (constants in `services/artifacts/pdf-page-previewer.ts`, unless a
  link says otherwise):
  - `PDF_PREVIEW_MAX_SOURCE_BYTES`: a larger stored PDF gets 422
    `pdf_preview_too_large`. The copy counts the bytes too, because the
    reported size can be wrong.
  - `PDF_PREVIEW_MAX_PAGES`: later pages are not rendered. `previewPageCount`
    is the number of pages that the viewer can show.
  - `PDF_PREVIEW_RENDER_SIDE_PX`: the longest side of a page image. Zoom in
    the viewer scales this image; it does not start a new render.
  - `PDF_PREVIEW_MAX_IMAGE_BYTES`: a larger page image is refused.
  - `PDF_PREVIEW_MAX_CONCURRENT`: tool runs at the same time in one backend
    process (`PdfPreviewSlots`, `services/artifacts/pdf-preview-slots.ts`).
    One tenant holds at most half of the slots (one, when there is only one),
    so a tenant with documents that render slowly does not hold them all.
    Tenants take turns for a free slot.
  - Time: each step of a request has its own limit. `PDF_PREVIEW_QUEUE_TIMEOUT_MS`
    is the wait for a slot, and `PDF_PREVIEW_COPY_TIMEOUT_MS` is the copy of
    the stored PDF. After either, and when the wait queue is full, the request
    gets 503 `pdf_preview_busy` with `retry-after`, because the document is
    not the cause. `PDF_PREVIEW_TIMEOUT_MS` is the tool run. At that limit the
    tool is killed and the request gets `pdf_preview_failed`.
  - `PDF_PREVIEW_MEMORY_LIMIT_MB`: on Linux, each tool runs under `prlimit`
    (`PRLIMIT_BINARY_PATH`) with this address space limit. On another
    platform the tools run without it, and the backend logs a warning at
    start.
  - Rate limit: the page count and each page count against `pdf_page_preview`
    ([data](data.md#rate-limits-and-quotas)).
  - A request that the browser cancels stops its tool (status 499 in the
    access log).
- Failures: a tool that fails or times out, a page that the document does not
  have, and output that is not a PNG image get 422 `pdf_preview_failed`. This
  includes an encrypted or malformed PDF. The log has the step and the reason
  only, never tool output, because it can quote the document. A tool that is
  not on the host gives the same answer, with `toolMissing: true` in the log;
  the backend does not check the tools at start.
- Storage: the stored PDF is read and never changed. The copy and the page
  image are in a private temporary directory that is removed before the
  response. No page image is saved or cached (`cache-control: private,
  no-store`), so each page request copies the stored object and renders again.
- PII: the page preview adds no scan and no rule. A page image shows all that
  is on the page, also embedded images and scanned pages that the PII scan did
  not read ([PDF OCR](pii.md#pdf-ocr)). An eligible verdict means that the
  file can be shown. It does not mean that each image in it was scanned.
- Viewer (`apps/frontend/src/components/pdf-page-viewer.tsx`): the preview
  dialog uses it in chat, in the artifact browser, in **Related files** and
  for project file versions. It has page navigation, zoom, a **Text** view
  (the `preview-text` routes) and a download button. For
  `pdf_preview_failed` and `pdf_preview_too_large` it shows the extracted
  text and the reason. For other failures it offers a retry, the text and the
  download. It holds the images of the pages shown last
  (`PdfPageImageCache`, `apps/frontend/src/lib/pdf-page-preview.ts`).

### Office preview

The preview shows the text and tables of a DOCX file, and the cell values of
the worksheets of an XLSX file. The backend extracts them
(`OfficePreviewer`, `services/artifacts/office-previewer.ts`, and
`extractOfficePreview`, `services/artifacts/office-preview-extract.ts`) and
returns JSON (`OfficePreviewSchema` in `@cogniplane/shared-types`). The
browser shows this JSON as text in React elements. No markup, style, script
or image of the file reaches the page.

- Formats: DOCX and XLSX (`OFFICE_PREVIEW_MIME_TYPES`). PPTX has no preview,
  and the upload allowlist (`lib/allowed-mime-types.ts`) does not admit it.
  Legacy DOC and XLS, and other Office formats, are not admitted either. A
  password-protected file is not a zip package, so its preview fails.
- What a DOCX preview shows: the paragraphs of the body in document order,
  headings (from the built-in Title and Heading styles, or an outline level),
  list items with their level, and tables as rows of cell text. A nested
  table shows as text in its cell. It does not show: formatting, fonts,
  images, charts, shapes, headers, footers, footnotes, comments, deleted
  tracked changes, field codes, or the numbers of a numbered list (each list
  item shows as a bullet). A list that a style alone sets shows as paragraphs.
- What an XLSX preview shows: each worksheet in workbook order, hidden sheets
  marked as hidden, with the cell values from A1. A cell shows its stored
  value: the cached result of a formula (never the formula, and nothing is
  calculated), numbers with up to 15 significant digits, booleans as TRUE or
  FALSE, numbers in a date or time format as an ISO date or time, and
  numbers in an elapsed time format (`[h]:mm`) as the total time. Other
  number formats (currency, percent, decimals) are not applied. Chart sheets,
  charts, images, comments and cell styles are not shown.
- Routes: `GET /artifacts/:artifactId/preview-office` and, for a project file
  version, the same `preview-office` route below
  `/projects/:projectId/library/files/:fileId/versions/:versionId`. A file of
  another type gets 422 `office_preview_unsupported`.
- Access: as for the [PDF page preview](#pdf-page-preview). The artifact route
  applies the download rule (`getReadable`, then `isArtifactPiiEligible`):
  an upload that a PII verdict holds or blocked gets 422
  `artifact_not_ready`, and no extraction runs. With the PII uploads scope
  on, Office uploads are rejected (`unsupported_mime`, [PII](pii.md)), so
  they are never previewed. The project route applies the access rule of the
  version content route. Each route checks before the extraction and again
  after it. A preview spends no download token and writes no audit event.
- Limits (constants in `services/artifacts/office-previewer.ts` and
  `services/artifacts/office-preview-extract.ts`):
  - `OFFICE_PREVIEW_MAX_SOURCE_BYTES`: a larger stored file gets 422
    `office_preview_too_large`. The read counts the bytes too.
  - The package: at most `OFFICE_PREVIEW_MAX_ZIP_ENTRIES` entries, counted
    before JSZip parses it. Each part is inflated in the zlib thread pool and
    only up to its limit (`inflateZipEntryPrefix`, `lib/bounded-zip.ts`):
    `OFFICE_PREVIEW_MAX_PART_BYTES` for one part and
    `OFFICE_PREVIEW_MAX_TOTAL_PART_BYTES` for all of them. A larger part is
    not refused: the preview shows what its first part holds, and says that
    it is cut. When the total is used up, later sheets are not read.
  - The XML scanner (`services/artifacts/office-xml.ts`) refuses a DTD, so
    no entity is expanded, and refuses malformed markup. It yields to the
    event loop while it scans. The text handling uses no regular expression
    that can backtrack on file content.
  - The answer: at most `OFFICE_PREVIEW_MAX_TEXT_CHARS` characters,
    `OFFICE_PREVIEW_MAX_BLOCKS` blocks, `OFFICE_PREVIEW_MAX_ROWS` rows and
    `OFFICE_PREVIEW_MAX_COLUMNS` columns per table or sheet,
    `OFFICE_PREVIEW_MAX_SHEETS` sheets, `OFFICE_PREVIEW_MAX_CELLS` cells in
    all tables of a document or all sheets of a workbook (empty cells that
    fill a row count too), and `OFFICE_PREVIEW_MAX_CELL_CHARS` characters per
    cell. Past a limit, the answer has `truncated: true` and the viewer says
    that it shows only the first part.
  - `OFFICE_PREVIEW_MAX_CONCURRENT` extractions at the same time in one
    backend process (`PdfPreviewSlots`); one tenant holds at most half.
    `OFFICE_PREVIEW_QUEUE_TIMEOUT_MS` (wait for a slot) and
    `OFFICE_PREVIEW_READ_TIMEOUT_MS` (read of the stored file) give 503
    `office_preview_busy` with `retry-after`. `OFFICE_PREVIEW_TIMEOUT_MS`
    stops the extraction with `office_preview_failed`. The budget is checked
    between slices of work, so it cannot stop one slice; the limits above
    keep each slice short.
  - Rate limit: each call counts against `resource_read`
    ([data](data.md#rate-limits-and-quotas)).
- Failures: a file that is not a valid package, has no main part, has
  malformed XML or a DTD, or takes longer than the budget gets 422
  `office_preview_failed`. The log has the step and the
  reason only, never file content.
- Process: the extraction runs in the backend process, not in a separate
  process as the PDF tools do: a separate script would have to work in each
  way the backend runs (tsx, the compiled output, the esbuild bundle and the
  tests). The bounds above hold its memory, its answer size and its time.
- Storage: the stored file is read and never changed. Nothing is saved or
  cached (`cache-control: private, no-store`).
- Viewer (`apps/frontend/src/components/office-preview-viewer.tsx`): the
  preview dialog uses it in chat, in the artifact browser, in **Related
  files** and for project file versions. It shows the limits of the preview
  and a download button. A document shows as headings, paragraphs, lists and
  tables. A workbook shows one sheet at a time, with column letters and row
  numbers. A failure that can pass offers a retry; the download stays
  available for every failure.

### Image input

A selected image artifact goes to the model as image content when the turn's
model accepts image input (`services/turn-images.ts`, called by
`services/turn-input-builder.ts`). This section is about that path only. The
image is also a workspace file, as other artifacts are; see [the workspace
copy](#the-workspace-copy-of-an-image).

- Access: the turn input reads only the artifacts that `POST /messages`
  resolved for the request (`resolveEligibleArtifacts`, `routes/messages.ts`).
  That step applies the session access of the caller and the eligibility rule
  above. A request that selects another artifact gets 400 and no turn runs.
- Model: `supportsImageInput` in `AVAILABLE_MODELS`
  ([models](models.md#add-a-model-or-provider)). `/models` returns it. A custom
  model gets no image.
- Formats: PNG, JPEG and WebP (`TURN_IMAGE_MIME_TYPES`). GIF, SVG and animated
  WebP are not sent.
- Limits (constants in `services/turn-images.ts`): `MAX_TURN_IMAGES` images in
  one turn, the first of the selection; `MAX_TURN_IMAGE_BYTES` for one image;
  `MAX_TURN_IMAGE_TOTAL_BYTES` for all images of the turn;
  `MAX_TURN_IMAGE_SIDE_PX` for the longest side. The size limits come from the
  provider limits for one image and one request.
- Memory: a turn holds its images in the backend process until it ends, also
  while it waits for an approval. `MAX_PROCESS_TURN_IMAGE_BYTES` limits the
  image bytes that all running turns of one process hold. At that limit a turn
  gets no further image, and the user gets the notice below.
- Checks and processing: the read stops at the size limit, also when the stored
  object is larger than the size on its row. The header must be of the declared
  format (`lib/image-info.ts`), because `write_artifact` accepts any declared
  type. The backend reads the header only. It does not decode, resize or
  convert the image, and it does not remove metadata such as EXIF: the model
  gets the stored bytes.
- Transport: the images are `image` entries of the runtime user inputs
  (`RuntimeUserInput`, `runtime-contracts.ts`), as base64 data. No storage URL
  and no download token goes to the model or the provider.
  `createPromptExtension` (`services/pi-durable/pi-extensions.ts`) adds them
  beside the prompt in the turn's initial model request without persisting them
  to durable storage.
- Not saved: this path writes the images to no durable runtime row, message row, turn
  event or log. The saved prompt text names the images that the model got for
  that turn. So a later turn sends an image again only while it is selected. In
  a project chat, the rebuilt history has no image of an earlier turn.
- Cost: while an image is selected, each model call of each turn sends it, and
  the provider counts it as input each time.
- Feedback: when the model does not get a selected image, the prompt text says
  so with the reason, and tells the model not to describe that image. The user
  gets a `runtime_notice` ("Images not sent to the model") with the file names
  and reasons, in each turn that selects such an image. The notice is saved
  with the reply, so a reload shows it. The artifact panel shows a note before
  the turn when the selected model does not accept image input.
- Cancellation: a stop or a lost lease aborts the storage read. The step is
  part of the turn setup, so the turn timeout covers it
  ([runtime](runtime.md#sessions-and-turns)).
- PII: an image has no PII scan, and image input adds no rule to the
  eligibility rule above. With the uploads scope on, a new upload of an image
  is rejected ([PII](pii.md#scan-paths)). An image with no verdict stays
  eligible: one that `write_artifact` created, or one uploaded while the scope
  was off. Such an image goes to the model provider without a scan when it is
  selected. The prompt scope scans the message text only.
- Limits of this feature: subagents do not get the images (the root agent gets
  them). A failure of the provider for an accepted image fails the turn as
  other provider errors do.

#### The workspace copy of an image

The rules of image input do not apply to the workspace copy
(`./artifacts/<name>`). The `read_file` tool (`services/pi-durable/tools.ts`)
returns an image file of up to 10 MiB as image content in a tool result. The
E2B workspace finds the type from the file extension (`BINARY_EXTS` in
`services/pi-durable/workspace/e2b-workspace.ts`). So:

- The model can get a selected image that image input refused (a GIF, or an
  image over a limit) when it reads the file. The prompt text tells a model
  without image input not to read image files, and tells a model that got an
  image not to read its file again. This is guidance, not a control.
- A tool result is part of the conversation. An image that the model read with
  `read_file` is stored in the durable conversation entry (`pi_durable_entries`)
  just like other tool results, and it goes to the model again in later calls
  through `@earendil-works/pi-ai`.

### Admin file index

Admin > Files (`GET /admin/artifacts`, `routes/admin/admin-artifact-routes.ts`)
lists files across the members of the caller's tenant. An owner or admin uses
it (`withAdmin`); a member gets 403 `admin_required`. The member browser (`GET
/artifacts`) stays limited to its caller.

- Scope: the files of each session of the caller's tenant, for a personal
  chat and for a project chat. The caller needs no project role, and the
  visibility of the project changes nothing ([admin access to session
  content](auth.md#admin-access-to-session-content)). The index, the admin
  download route and the token gate have the tenant as their only scope, so
  a file that the index shows is a file that the download route accepts. A
  personal chat that its owner moves into a project stays in the index.
- A row of a project chat names its project (`projectId`, `projectName`;
  both null for a personal chat). The files of the project library
  (`project_files`) are not artifacts and are not in the index.
- The index reuses the search, filters, sort orders and keyset pages of the
  member browser (`ArtifactStore.listForAdmin`, `artifactPageQuery`). It adds
  one filter: `userId`, the member who owns the files. Each row has the owner's
  email, the chat's name and the project. A row has no storage key and no
  checksum.
- A cursor holds a position and the fingerprint of the filters, not a tenant or
  a member. Each page applies the caller's tenant in the query and in RLS, so a
  cursor from another tenant returns only the caller's own files. A cursor of
  the member browser, or of another `userId`, gets 400
  `cursor_sort_filter_mismatch`.
- The position is client input that goes into a cast of the query, so the
  decoder (`decodeArtifactCursor`) accepts only values that the cast accepts:
  the time as UTC text with microseconds (`utcMicrosText`), a safe integer
  for the size and for the row id, a name without the NUL character. Any other
  cursor gets 400 `malformed_cursor` before the query runs. This applies to
  the member browser too. The decoder also reads the time that the store
  wrote before (`created_at::text`), so a list that a browser loaded before
  that change can load its next page.
- File states:
  - Deleted files and derived records are not listed.
  - Pending, processing and failed files are listed with their status and
    cannot be downloaded.
  - A file that a PII verdict holds (pending, blocked, failed scan) is listed
    with the verdict and cannot be downloaded. This includes a file whose
    stored object was released after a rejection.
  - The files of a chat in Trash (personal or project), and of a member who
    was removed from the tenant, stay listed and can be downloaded. On the
    member routes, the files of a project chat in Trash are not available.
  - `canDownload` on a row is the download rule above at the time of the read.
    It does not show that the stored object exists.
- Download: the row uses `POST /admin/artifacts/:artifactId/download-token`.
  That route checks the tenant and the download rule again, and writes
  `admin.artifact.download_token_minted` with the token. The event names the
  owner, the session and the project. The route locks the session row, so a
  move of the chat into a project waits for the commit and the event names
  the project that the session had. `GET /downloads/:token` checks that the
  issuer is still an owner or admin, applies the download rule again, and
  writes `artifact_downloaded` with the admin as the actor and the owner, the
  session and the project in the payload. The recent activity of the project
  does not show this event
  ([auth](auth.md#admin-access-to-session-content)). A read of the index
  writes no audit event, as for the session list.
- Migration `103` adds the index `idx_artifacts_tenant_created` for the default
  order (newest first in the tenant). The name and size orders have no index of
  their own, as in the member browser. Deployment:
  [migration limits](../operations.md#migration-limits).

### Bulk actions in the artifact browser

Select up to 20 files. Filtering, sorting and loading another page keep the
selection. The count includes selected files outside the current view.
Leaving the page clears the selection. Both actions process one file at a time
and show a result for each file. After a partial result, failed and skipped
files stay selected. A complete export keeps the selection for a subsequent delete.

- **Export.** The browser requests and redeems a fresh download token for each
  file. The download rules above apply at both steps. The browser creates one
  uncompressed ZIP with up to 32 MiB of file content. It checks the listed
  size before requesting a token, checks the response length, and counts the
  bytes as it reads. It skips files that exceed the remaining space. Numbered filenames keep entries distinct, including files
  with the same name. Download the prepared ZIP before preparing another one.
  Downloads share a ten-minute time limit. At the limit, the ZIP includes the
  completed files. Cancelling discards the entire export. Downloads that the
  backend authorized keep their audit events even if the user cancels, a read
  fails or the actual size exceeds the available space. A retry checks access
  again.
- **Delete.** The confirmation lists every selected filename. Each confirmed
  file gets its own `DELETE /artifacts/:artifactId` request. The file must
  belong to the current member and an active chat. For a project chat, the
  member also needs editor or owner access to the active project. Uploads and
  generated files in the ready or failed state can be deleted, including files
  blocked by PII policy. Each transaction marks the file and its internal derivatives
  in that chat deleted, records `artifact.deleted`, and queues their storage
  keys for reference-aware cleanup.
  Existing copies in project libraries or workspaces are separate. Download
  tokens for the deleted artifact stop working. Repeating an authorized delete
  returns success without writing another event. Stopping finishes the current
  request and skips the remaining files. A request that times out can be retried.
