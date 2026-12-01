# NbkristQik Library — plan

A reading room inside the bot. Students open their subjects in a Telegram
mini app or a one-time PC browser link, read the material on the phone, and
can download a PDF stamped for their own account. The clean source PDF never
leaves the server.

Status: plan of record. Phases 1 to 5 are built and tested; the rest are
still to do. Supersedes the viewer and storage sections of
`docs/DOCUMENTS.md`; the content model in that file still stands.

| Phase | What lands | State |
| --- | --- | --- |
| 1 | catalogue snapshot + parser script + tests | **done** — `data/syllabus-catalog.json`, 7 departments, 161 KB |
| 2 | session exchange, subject list | **done** — `/api/library/session`, `/subjects`, `/me` |
| 3 | ingest CLI, document builder, one subject | **done** — `dist/tools/ingestLibrary.js`, the HTML builds, one unit tested |
| 4 | the reader: page window, saved place, zoom | **done** — `DocumentReader.tsx`, `usePageWindow.ts` |
| 4a | the reader's zoom: pinch, double tap, controls | **done** — `zoom.ts`, `DocumentReader.tsx` |
| 5 | bot entry points | **done** — `/library` command and the app's Library section (admin-first) |
| 6 | abuse detection, admin flags, search | partly — the five-minute document counter is in; the admin panel and search are not |
| 7 | the rest of the corpus, assignments, announcements | to do |

## 0. What we are building

One Telegram mini app, "NbkristQik Library":

- The bot's menu button opens the app index. The **Library** section appears there only when `/api/config` reports the shelf open (admin-first); `/library` remains the same entry for the admin while the shelf is closed.
- The app lists **their** subjects for the running semester, taken from their
  registered roll number.
- Tapping a subject opens the material as pages, rendered on the phone.
- Pages arrive as vector SVG — the PDF's own page layout, with an opaque
  per-reader watermark token drawn into them. A separate download endpoint
  returns a PDF stamped with the same token; the clean source is never served.

The library holds what `NbkristQik-docs` produces: the re-typeset, syllabus-exact
study documents, one PDF per subject unit.

## 1. Rules we hold ourselves to

1. **Telegram, or a one-time PC link.** A client must present signed
   `initData`, or exchange a single-use link minted in the bot's private chat.
   There is no public browser login and no link that works twice.
2. **Registered only.** No roll number, no library. The gate is the existing
   `/register` flow.
3. **A download is per-reader.** The source PDF never leaves the server. A
   download is a PDF stamped with the reader's opaque token, and it is
   entitlement-checked like a page. The text in that PDF is selectable; the
   token, not DRM, is the control.
4. **Only the pages on screen are resident.** Pages are fetched as the reader
   scrolls and dropped as they scroll away.
5. **Every page is attributable.** Each delivered page carries the reader's
   opaque watermark token, drawn into it on our side.
6. **A leak points at one person, and we can act.** Bulk pulls are counted and
   flagged.

## 2. Shape of the system

```
Telegram app (mini app, our own origin)
  │  window.Telegram.WebApp.initData  (signed by Telegram, verifiable with the bot token)
  ▼
POST /api/library/session      →  exchange initData for a short-lived cookie
  │
  ▼
GET  /api/library/subjects     →  this student's subjects (entitlement applied)
GET  /api/library/document/:id →  the document's metadata, and may I read it
GET  /api/library/page/:id/:n  →  ONE page, watermarked, no-store
  │
  ▼
Express (production host, port 3000, behind nginx)
  ├─ session store      Redis (already running)
  ├─ catalog            data/syllabus-catalog.json (committed snapshot)
  ├─ registry           SQLite  (library_documents, library_reads)
  ├─ vector pages       $DIR/data/pages/<doc>/p001.svg  (disk, pre-rendered)
  └─ watermark          SVG text overlay of the reader's token, per request
```

Everything the student can reach is behind one auth check. The bot token never
leaves the server.

## 3. Access: Telegram or one-time PC link, registered-only

Five gates, in order. The first two are convenience; registration and
entitlement are the wall; the last keeps an unfinished shelf to the admin.

**Gate 1 — client (Telegram or PC link).** In Telegram the app reads
`window.Telegram.WebApp.initData`. On a computer the student opens the
one-time link the bot sends in private (`?pc=...`). A browser with neither
sees "Open this from Telegram" and makes no library call. This is a
convenience gate, not the wall.

**Gate 2 — session (enforced).** The app posts `initData` or the one-time
`pcToken` to `POST /api/library/session`. The server verifies `initData` with
the existing `verifyInitData()` (HMAC-SHA256 against the bot token, 24 h
replay window), or consumes the PC token once, and answers with a session
cookie:

- `nbq_lib` — random 32-byte token, `HttpOnly`, `Secure`, `SameSite=None`,
  `Partitioned`, `Path=/`, 12 h expiry for Telegram, 1 h for a PC link, stored
  in Redis with the Telegram user id and session kind. The PC shelf shows a
  sign-out because a computer may be shared. `None` + `Partitioned` is what
  lets the cookie survive Telegram Web: there the mini app runs in an iframe on
  `web.telegram.org`, every request is cross-site, and a `Strict` cookie is
  stored but never sent back (that was the PC-only 401). Local http dev keeps
  `SameSite=Lax`, because `None` demands `Secure`. A browser can hold the old
  Strict copy and the new Partitioned one at the same time, so the server
  tries every `nbq_lib` value and uses the first one Redis still knows.
- The cookie is the only credential for every later call. `initData` is never
  put in a query string, so it never lands in nginx access logs, in a
  `Referer` header, or in a shared screenshot of the URL bar.

**Gate 3 — registration (registered-only).** The session carries a user id.
`GET /api/library/subjects` looks up `registrations.userId → roll_no`. No row,
no subjects: the app shows the roll form (or tells the student to run
`/register`) and stops. The roll must also exist in `studentsnew`, the
college master table, so a typed-in roll cannot be a ghost.

**Gate 4 — entitlement (this subject only).** Every page request re-checks
that the requested document's subject code is on the reader's own list for
their department, regulation and year-sem. A student who somehow gets a
document id still gets a 403 on the pages of a subject that is not theirs.

The join is the code, not the row's department. One paper is cut once and
listed by every branch that follows it (Chemistry is 23BS11T2 in CSE, IT,
AIDS and both CSE variants; DBMS is 23AD22T1), so an IT student at 3-1 reads
the same Computer Networks file as a CSE student at 3-1. A row whose code the
catalogue snapshot cannot place falls back to the strict department and
semester match, which is also how a fresh ingest stays readable before the
snapshot is refreshed.

Elective options count as the reader's own list too. The college data records
the year-sem and the branch, never which elective a student chose, so the
shelf offers every elective the catalogue lists for that semester (OOAD and
Soft Computing at 3-1); hiding them would hide Soft Computing from the
students who did pick it.

Why we host the app on our own origin: the cookie must be same-origin with
the API. Served from GitHub Pages the API would be a third-party origin, and
iOS WKWebView blocks those cookies by default, which would break the session
for half the students. Same origin keeps the request path short and the cookie
under our control; Telegram Web still embeds the app cross-site, so the cookie
is also `SameSite=None` and `Partitioned` (CHIPS) to survive that iframe.

**Gate 5 — the library is the admin's until it is filled.** While the shelf
holds only a unit or two, `LIBRARY_ACCESS` is `admin` (the default). Then:

- `/library` stays out of the public command list.
- The global menu button always opens the app index — the register, the roll
  and the issue desk are useful whatever the shelf holds. The library tab and
  index row appear only when `/api/config` says `libraryOpen`; a deep link to
  the closed shelf returns to the index. The admin sees the shelf in preview.
- The admin's chat gets the command in its scoped list as well.
- `POST /api/library/session` refuses any other Telegram account with
  `403 The library is not open yet.`, and `requireSession` re-checks the
  session, so a cookie minted before the switch is useless after it. The app
  turns that refusal into a calm "the library opens soon" page rather than an
  error.
- `/library` typed by a student answers in private with one line, and says
  nothing in a group.

Opening it later is `LIBRARY_ACCESS=all` in the unit's environment and a
restart. The flag is read per request, so the gate and the bot menus agree
without a rebuild.

**Cost.** The app is one shipped SPA at
`https://checker.tobioffice.online/library/`, served by Express as static files.
The leaderboard, register and report surfaces are sections of it, not separate
apps. The old GitHub Pages app entry points are retired; the marketing site
remains a separate static surface under `src/web/public/site/`.

## 4. Which subjects a student gets

### 4.1 The catalog

The college publishes the syllabus of every subject with its code:
`https://at.nbkrist.org/Syllabi/showSyllabi.php?dept=CSE` (also ECE, EEE, IT,
ME, CE, AIDS, CSE(DS), CSE(AIML)). Each page is one table: regulation, then
"I Year - I Sem" style headings, then subject entries like
`( 23CS31T2 ) Computer Networks & Internet Protocols.pdf` linking to the
official syllabus PDF.

`scripts/sync-syllabus-catalog.mjs` parses those pages with cheerio and
writes `data/syllabus-catalog.json`:

```json
{
  "version": 1,
  "generatedAt": "2026-10-21",
  "departments": {
    "CSE": {
      "R23": {
        "31": {
          "core": [
            { "code": "23CS31T1", "name": "Artificial Intelligence" },
            { "code": "23CS31T2", "name": "Computer Networks & Internet Protocols" }
          ],
          "elective": [{ "code": "23CS31E1", "name": "Object Oriented Analysis And Design" }]
        }
      }
    }
  }
}
```

The tool that writes it is `node dist/tools/syncSyllabusCatalog.js` (the
parser itself lives in `src/services/library/syllabusParser.ts`, unit tested
against a saved fixture).

`kind` is `core` or `elective`; electives (OE/PE/HONOURS/MINORS blocks) are
recorded but not auto-assigned, because which elective a student takes is not
in the roll number.

The snapshot is committed and read at boot. The live site is slow and changes
without notice, so nothing in the request path touches it. A manual run
refreshes it.

What the first run found, so nobody is surprised later:

- The college's pages are not tidy. The regulations are not nested the same
  way (some blocks sit in a card, some in a collapse, some beside it), and
  the label styles differ per department: CSE says `CORE`, `OE-2`, `P-2`;
  IT and the AI departments say `CORE SUBJECTS`, `OPEN ELECTIVE-I`,
  `PROFESSIONAL ELECTIVE-I`. The parser reads the flat document order and
  keys on the year-sem in the file path, which is the one thing every
  department agrees on.
- Electives listed inline in a semester block are split out by their code
  (`…E1` professional, `…O1` open), so they never reach a student who did
  not pick them.
- **ECE and ME publish no subject codes at all** — their links are bare file
  names. There is nothing to key a document on, so those two departments are
  not in the catalogue. The library opens CSE first; the other departments
  need the college to publish codes, or a mapping of our own.
- The R23 CSE scheme stops at IV-I: the college has not published IV-II
  subjects for it, so the catalogue has seven year-sems, not eight.

### 4.2 The student, resolved

From the registration's roll number:

| Field | Source | Example |
| --- | --- | --- |
| roll | `registrations.roll_no` | `23CS1042` |
| year + sem | `studentsnew.year` (the portal's `yearSem`, e.g. `31`) | `31` → III year, I sem |
| branch | `studentsnew.branch` (portal branch id) | `5` → CSE |
| entry year | first two digits of the roll | `23` → 2023 |

`studentsnew.year` is already the college's own `yearSem` code (`11`…`42`),
set by `/syncdb`, so it maps straight onto the catalogue's year/sem keys.
The portal branch id maps to a department through the existing `BRANCHES`
table: `5→CSE`, `23→AI_DS`, `32→CSE(DS)`, `33→CSE(AIML)`, `4→ECE`, `2→EEE`,
`11→CE`, `7→ME`, `22→IT`. The site's own department names are not identical to
the portal's (`AIDS`, `CSE(DS)`, `CSE(AIML)`), so that small table needs one
confirmation pass per branch before the library opens to other departments.
Phase 1 is CSE only.

**Regulation** comes from the entry year in the roll: 2023 and later are R23,
2020–2022 are R20, 2019 is R19, 2017–2018 are R17, 2016 and earlier are R13.
The catalogue holds every regulation, so the lookup is exact for any batch.

### 4.3 From subject list to library documents

Our library is keyed by the same college code (`23CS31T2` for Computer
Networks, `23AD22T1` for DBMS), so the join is a code match, not a fuzzy
title match.

```
roll → (dept, regulation, yearSem)
     → live documents for that key
     → one shelf row per subject, with the units we hold
```

A student in III-I (CSE) sees the subjects we have cut for III-I, not the
whole syllabus. The catalogue still resolves the student and names the
subjects, but the shelf only lists material we hold. A semester we have not
reached yet gets an empty shelf with one line saying so, not a list of
promises.

## 5. Content delivery: vector pages for reading, stamped PDF for download

This is the core of the request. The PDF is rendered once into vector pages,
each page is watermarked per reader, and pages are served one at a time.

Why vector SVG and not page images: the first shelf served stamped JPEGs, and
the raster compositing (libvips, via sharp) held native memory it would not
give back — a few readers at once pushed the 1 GB box into swap and took the
bot down with it. An SVG page is the PDF's own page with its glyphs as vector
paths: no native image library, no raster memory, the same layout as the PDF,
and the ink stays sharp at any zoom.

### 5.1 Render once, at ingest

When a document is ingested, the server renders every page to an SVG and
keeps the pages on disk. The source PDF stays on the server.

- Tool: poppler's `pdftocairo -svg` (`apt install poppler-utils` on the production host;
  sudo is available), run **outside** the systemd service so the 600 MB
  `MemoryMax` on `nbkristqik.service` is never in play.
- Output: one SVG per PDF page, the page size in points (A4 is about
  595 × 842), every glyph a vector path, every figure inline. Roughly 300 KB
  a page, about 100 KB gzipped; nginx is configured to gzip `image/svg+xml`
  on this site.
- Layout: `$DIR/data/pages/<docId>/p001.svg`, `p002.svg`, … The page number
  is the file name, so the server never has to scan a directory.
- 30 pages of a unit is about 9 MB of disk. The whole shelf is 443 MB. The
  server has 41 GB free. Fine.

### Downloads in a mini app

The PDF button opens the stamped file in the platform's own viewer rather
than embedding one: the app asks `POST /api/library/document/:id/open` for a
short-lived one-document link and hands it to `WebApp.openLink`. On a phone
that is Safari or the system browser, whose native PDF viewer zooms smoothly
and needs nothing from us; on a computer it is the browser's viewer. The file
is served `inline`, and the link stands in for the session cookie because the
viewer's browser has a different cookie jar. It is opaque, bound to one
reader and one document, and lasts an hour.

A client too old for `openLink` falls back to `POST
/api/library/document/:id/send`: the bot uploads the stamped copy to the
reader's own chat. The chat was the only route to a file before the viewer
link, and it still works everywhere. A send is rate limited to thirty an hour
per account (`lib:send:{userId}` in Redis), with `429` and `Retry-After` past
that.
`WebApp.downloadFile` is not used: it is Bot API 8.0 only, and the viewer link
works now.

The clean PDF is not served, ranged, or proxied. The only endpoint that
returns document bytes is `/api/library/document/:id/pdf`, and it returns a
per-reader stamped copy, not the source. See `docs/PDF-DELIVERY.md` for the
cache and efficiency model.

### What the stamp costs

The download is stamped by `bin/pdfstamp`, the Rust binary described in
`docs/PDF-DELIVERY.md`; it replaced pdf-lib on 20 November 2026. On the
development box a 100-page text PDF stamps in 3.5 ms with a 14 MB peak, where
pdf-lib needed 37 ms warm (88 ms cold) and 67 MB of marginal memory. A
300-page document is 9.6 ms / 14 MB against 103 ms / 110 MB. A 20 MB source is
10.6 ms / 43.5 MB against 40 ms / 71 MB. Every page carries the footer. The
first download pays this; every cache hit is a stat and a send.

### 5.2 Watermark per reader

Every **reader** page is stamped with the reader's mark before it is sent:

- A diagonal repeat down the page at 5% opacity: a deterrent, not the
  identifier. A person reading the page does not notice it.
- A footer line at 42% opacity carrying the reader's **token**, an opaque code
  like `NBK-7F3A-2C19-8B44-D106` (four groups of four hex characters, 64 bits).
  It is derived from the Telegram user id and a server secret, so it says
  nothing to the student about what is being tracked, and it is recorded with
  every page read, so a page that turns up in the wrong hands is resolved to
  one account.

The reader's Telegram id and roll number are **not** on the page. A roll
number in a shared photo is a name in the college's records; the token is
not.

The footer is deliberately tuned: at 42% opacity tesseract still reads the
token straight out of a screenshot, while a person reading the page barely
notices the line. A screenshot keeps it perfectly legible.

The mark is applied **server-side**, into the delivered bytes, as SVG `<text>`
elements. If it were drawn by the client, a student could remove it in one
line of JavaScript.

Because the base page is watermark-free, one page file serves every reader;
the overlay is per request and is a string insertion.

The **whole-PDF download** is lighter: one footer at the bottom of every page,
no diagonal repeat. The source page's graphics state is wrapped so the footer
stays at the bottom even for Chrome/Skia handouts, which start with a global
flipped `cm`. Every page names the account the file was issued to. See
`docs/PDF-DELIVERY.md`.

To resolve a token back to a student:

```
node dist/tools/resolveWatermark.js NBK-7F3A-2C19-8B44-D106  # a token off a page
node dist/tools/resolveWatermark.js --user 123456789  # a user's token
```

### 5.3 Stream per page

`GET /api/library/page/:docId/:page` returns one SVG:

- `Cache-Control: private, max-age=300` — only the reader's browser may keep
  a page, and only briefly.
- `Content-Disposition: inline` with no filename, `X-Content-Type-Options: nosniff`.
- `Cross-Origin-Resource-Policy: same-origin` — no other site can embed it.
- No multipart or ten-page bundle. A whole-document download is the separate
  stamped PDF endpoint, not a bundle of SVG pages.

The client keeps the current page and one page either side. Everything else
is dropped: the object URL is revoked and the bytes are released. Scrolling
back up costs one request.

### 5.4 What the student can and cannot do

| Action | Result |
| --- | --- |
| Read the material on the phone | works, by design |
| Select or copy the text | impossible: the page is vector outlines, there is no text layer |
| "Save image as" from the browser | the page is shown from a blob URL, and the saved copy carries their token |
| Save the page as PDF | impossible: no PDF reaches the device |
| Open the network tab and copy the SVG | they can, and the copy carries their token |
| Screenshot or photograph the screen | they can, and it carries their token |
| Read the whole subject in one burst | counted, throttled, and logged |

## 6. Data model

Three new tables in the embedded SQLite (`data/qik.db`).

```sql
-- one row per ingestable document (a subject unit, or a whole subject)
CREATE TABLE IF NOT EXISTS library_documents (
  id           TEXT PRIMARY KEY,      -- "23CS31T2-u2"
  code         TEXT NOT NULL,         -- college subject code
  title        TEXT NOT NULL,
  dept         TEXT NOT NULL,         -- CSE
  regulation   TEXT NOT NULL,         -- R23
  year_sem     TEXT NOT NULL,         -- "31"
  unit         TEXT,                  -- "II" (NULL for a whole-subject file)
  kind         TEXT NOT NULL,         -- material | assignment
  source_path  TEXT NOT NULL,         -- data/docs/23CS31T2-u2.pdf (server only)
  page_count   INTEGER NOT NULL,
  bytes        INTEGER NOT NULL,
  status       TEXT NOT NULL,         -- live | coming_soon
  version      INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (code, unit, kind)
);

-- every document delivery, for abuse detection and for "who read what"
CREATE TABLE IF NOT EXISTS library_reads (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL,
  doc_id     TEXT NOT NULL,
  page       INTEGER NOT NULL,
  at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_library_reads_user ON library_reads (user_id, at);
CREATE INDEX IF NOT EXISTS idx_library_reads_doc  ON library_reads (doc_id, at);
```

`library_reads` grows slowly (one row per document open). It is the evidence trail
for a takedown, and the input for the bulk-pull detector.

The catalogue snapshot is a committed JSON file, not a table: it is reference
data, reviewed in a diff, and read at boot.

## 7. API surface

All under `/api/library`, all behind the session cookie, all rate limited.

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/api/library/session` | verify `initData`, set the cookie, return the student summary (roll, name, year-sem, branch) |
| DELETE | `/api/library/session` | drop the session (the app's "log out of the library") |
| GET | `/api/library/subjects` | the student's subjects, each with unit count and live status |
| GET | `/api/library/document/:id` | one document: id, code, title, unit, pages, version |
| GET | `/api/library/page/:id/:page` | one watermarked vector page |
| GET | `/api/library/search?q=` | search over subject titles and unit titles (v2, over extracted text) |

Rate limits, from the existing `createRateLimit` helper and Redis:

- 60 session exchanges per user per hour.
- Every other library call rides the global API limit: 3,000 per 15 min per
  account, with a 60,000 per 15 min per-IP backstop.

A page burst is not blocked outright; it is counted, and 300 pages inside 5
minutes raises a flag on the student and an entry in the admin panel.

## 8. The viewer (front end)

The app is one Vite entry in `src/web`: `app.html` → `src/web/src/app-main.tsx`,
built with `base: "/library/"` and served by Express from `$DIR/public/library`.
It holds every surface, not only the shelf — see §8a. The old standalone
GitHub Pages entry points are retired; only this app and the static marketing
site remain.

Structure:

- `AppShell.tsx` — the shell: the band, the hash router, the index page
  and the tab rail; the sections publish their figures into the band.
- `views/LibraryView.tsx` — the gate, then the shelf: the student's subjects
  as register rows, a subject's units, and the reader when one is open.
- `views/DocumentReader.tsx` — the reader. A vertical scroll of pages; each
  page is an SVG image in a fixed box, with the unit head band above it.
- `usePageWindow.ts` — the windowing logic: which pages to fetch, which to
  drop, and the blob URL each page is shown from.
- `pagePosition.ts` — the page box ratio and the page-at-the-middle
  arithmetic, both unit tested.
- `zoom.ts` — the zoom model: the ladder, the clamp, and the arithmetic that
  holds a point under the finger through a zoom, all unit tested.

### 8a. The app shell

The bot's one button opens the app, and the app is the whole product on one
screen:

- **The first screen** is the roll form: who is reading and how to save or
  edit their roll number. The register opens from its tab.
- **The tab rail** at the foot of the screen carries the tabs — Profile,
  Ranks, Issues and, when the shelf is open, Library. The open tab is
  accent-coloured, not filled.
- **One band.** A section never draws its own head; it publishes one figure
  into the band's stamp (ready units on the shelf, students on the register)
  through `useBandStamp`.
- **Routes** make every section reloadable and deep-linkable. The hash carries
  `#/rank`, `#/library`, `#/profile`, `#/issues` (the reports list),
  `#/issues/new` (a new report) and `#/issues/QIK-0007`; the bot's buttons
  carry the same path in `?page=`, which
  `takePageLink` folds into the hash on load. Telegram overwrites the fragment
  with its own launch data, so a hash written by a button never arrives.
- **The reader takes the screen.** While a page is open the band and the tabs
  step away and the reader carries its own head.
- **The Telegram back arrow** is a stack (`backButton.ts`): the reader closes
  first, then the section returns to the first screen.

### The reader, in detail

- Each page is an SVG fetched from the server and shown from a blob URL in an
  `<img>`, not a canvas: the DOM holds no document URL, and the browser draws
  the page's vectors at whatever size the zoom asks for.
- The page sheet is white, like the printed page. The PDF's figures are set
  on white, so a cream sheet would put every diagram in a white box.
- The page SVG is transparent where the PDF has no ink, so the loading
  skeleton under it is hidden as soon as the page is drawn; otherwise its
  page number and `Loading` label show through the page.
- Each page box is fixed to the paper's ratio (1 / 1.414) so the scroll
  height is right before any page has loaded. A box left at the wrong ratio
  is not cosmetic: a landscape box squeezes a portrait page and can put the
  last page beyond the reach of the scroll.
- The page bytes live in a `Map<page, {blob, url}>` capped at twelve
  entries. When a page falls out of the window its object URL is revoked and
  its image is cleared.
- **The window never drops a page the reader is looking at.** The reader
  tells the window which pages it wants; the window releases only the rest.
  Getting this wrong leaves blank frames on the screen: a page cleared while
  it is still in view is never redrawn, because the observer has nothing
  left to report.
- Under every page sits its number and a `Loading` label, so a page on its
  way reads as loading rather than broken. The page covers it once drawn.
- A page whose fetch failed is retried once. If both tries fail the page
  says `Did not load · tap to try again`, in the red correction ink, and the
  tap fetches it again.
- The counter follows the scroll, not only the moment a page enters or
  leaves the window. It is computed from the first two page boxes, so the
  last page reads as the last page.
- The reader remembers the page it stopped on, per unit, for the life of the
  tab, and opens there next time.
- The unit ends with an `End of Unit` rule and a way back to the units.
- `user-select: none`, `-webkit-touch-callout: none`, `contextmenu` prevented,
  `draggable={false}` on the page, and `touch-action: pan-x pan-y` so the
  page still scrolls normally and a zoomed page can be panned across.
- **When the app goes to the background** (`visibilitychange`), every page is
  released, so the Telegram app switcher does not hold a readable snapshot
  of the material.

### The zoom

The page is vector, so it can be made bigger without the server sending
anything else, and the ink stays sharp at every zoom. The zoom is a custom
property on the pages column (`--zoom`), and the page boxes are sized from
it, so the whole document scales together and the scroll geometry stays true.

- The zoom is written straight onto the column, not held in state, because a
  pinch changes it every frame. The page list is built once and kept.
- The point under the finger stays under the finger. The point is measured in
  fit-width pixels, which do not move when the zoom does, and the scroll is
  corrected by the distance that point travelled.
- The buttons zoom about the middle of the screen, not the page's corner. A
  zoom that grows from the corner walks the text under the student's eyes off
  the screen, and the next second is spent hunting for the place they were
  reading. The middle holds still.
- Four ways in: the `- / % / +` controls in the head band, a pinch, a double
  tap, and Ctrl with the wheel on a desktop.
- The pinch is two fingers anywhere on the reader, head band included: two
  fingers are the gesture, and a student who rests one on the band still means
  it. The double tap stays a page gesture (`400 ms` apart, within `48 px`), so
  a double tap on the way back does not zoom.
- A double tap zooms to 250% on the spot, or back to fit.
- The zoom runs from 80% to 300%.
- The browser's own pinch is off (`maximum-scale=1` in the viewport, and the
  reader's own touch handlers), so the reader's zoom is the only zoom.

### Look

Per `DESIGN.md` (the Telegram-native system): dark ground, one surface band per
screen, 1px gaps between grouped rows, Figtree, sentence case, tabular numerals
for page numbers and counts, and the two blues (`#4cb2ff` for pointers,
`#248bda` for the one filled action).

The reader's toolbar is two rows on the `#212a33` surface. The first carries the
accent back chevron, the subject at 15/600 with a 12/16 "Unit 1 · 42 pages" line,
and the accent PDF action. The second holds the page position (`12 / 29`, tabular,
current page white) and the zoom controls: out, the zoom as a percentage, in;
tapping the percentage fits the page to the screen again. The toolbar's top
padding includes Telegram's safe-area and content-safe-area insets, and a 2px
accent rule along its bottom edge fills as the unit is read. Pages sit on the dark
ground as white sheets with a soft float shadow; the watermark is the only thing
on them that did not come from the PDF.

## 9. Ingest: how a subject gets into the library

Manual and curated, like everything in `NbkristQik-docs`. No auto-publishing.

### The whole corpus at once

`scripts/ingest-docs.mjs` turns the docs checkout into rows: it reads each
subject folder's code from `queue.json` (the six folders that predate the code
column are mapped in the script), checks the code against the catalogue
snapshot, and drives the ingest CLI for every `final/UNIT-<n>-retypeset.pdf`
(units I to VI; Prompt Engineering is the one six-module subject). Dry run is
the default.

```
node scripts/ingest-docs.mjs --docs ~/Projects/NbkristQik-docs            # plan
node scripts/ingest-docs.mjs --docs ~/Projects/NbkristQik-docs --run      # ingest
node scripts/ingest-docs.mjs --docs ~/Projects/NbkristQik-docs --plan /tmp/plan.json
```

The corpus lives on the admin's box and the pages live on the server, so the
plan can be carried over: copy each PDF to `data/incoming/<id>.pdf` on the
server, rewrite `file` in the plan to that path, then run the script there
with `--app /home/ubuntu/nbkristqik --run-plan /tmp/plan.json --run`. A unit
whose bytes already match the installed copy is skipped, so a second run only
touches what changed. Back up `data/docs/` into `data/docs/versions/<date>/`
before a bulk run: re-ingesting overwrites the source PDF.

### One unit by hand

1. The docs pipeline finishes a unit and hands over the PDF (the printed
   `unitN-retypeset.pdf`).
2. The admin drops the file on the server (`scp`) and runs the ingest CLI,
   modelled on the existing `syncdbCli.ts`:

   ```
   node dist/tools/ingestLibrary.js \
     --file ~/inbox/23CS31T2-u2.pdf \
     --code 23CS31T2 --unit II --dept CSE --year-sem 31 --kind material
   ```

   The CLI: validates the code against the catalogue snapshot, copies the file
   to `data/docs/`, renders every page to an SVG with `pdftocairo`, writes the
   pages to `data/pages/<id>/`, records the row in `library_documents`, and
   prints what went live.
3. Verify in the app: open the subject as that student, read the first and
   last page, check the watermark and the zoom.
4. Announce in the channel: "Computer Networks Unit II is up in the library."

A new version of a unit is a new row version plus a fresh page set; the old
page set is deleted after the swap, and the old PDF is kept in
`data/docs/versions/` as the rollback.

**Unit per document, or one PDF per subject?** This plan uses one document per
unit. The earlier plan (`docs/DOCUMENTS.md`) said one PDF per subject with
chapters as page ranges. Unit-per-document is easier to operate: the docs
pipeline already produces unit PDFs, each stays well under the Bot API
download cap, a new unit does not re-render the rest of the subject, and a
bad unit can be re-cut without touching its neighbours. The student sees the
same two-level navigation either way (subject → unit → pages). The merged
full-subject PDF can still be produced later for the "print the whole subject"
case.

## 10. Abuse, audit, and the honest limits

- **Per-read accounting.** Every document delivered is a row in `library_reads`.
- **Bulk-pull detector.** More than 300 pages in 5 minutes for one user: flag
  the account, show the student a short notice in the app, and put it in the
  admin panel. The bot can also refuse further page calls for that user for
  an hour.
- **Takedown.** A flagged user id maps to a Telegram account, which is the
  point of the watermark.
- **No indexable surface.** The pages are behind a cookie-authenticated API;
  nothing is public, so nothing gets indexed or scraped by a search engine.
- **What we cannot do**: stop a photograph, stop a motivated person with
  devtools inside Telegram Desktop, or stop a student from reading a page and
  retyping it. We can stop the file, the text, the bulk copy, and the
  anonymous leak. That is the honest ceiling, and it is the right ceiling for
  study material the students are supposed to keep.

## 11. Running it

- **Server**: the production host, Express on 3000 behind nginx at
  `checker.tobioffice.online`. The library SPA is served by Express from
  `$DIR/public/library`; nginx needs no change, the existing `location /`
  already proxies to Express. The SPA is a separate Vite build
  (`src/web/vite.library.config.ts` → `dist-library/`) because it is the only
  page that talks to `/api/library`.
- **Packages**: no Node native modules on the server. The PDF download path
  adds one small native binary, `bin/pdfstamp` (Rust), built on the deploy
  machine and shipped by `scripts/deploy.sh`; the page path is still plain
  string work. `poppler-utils` via apt gives `pdftocairo` and `pdfinfo` for
  the render, and the ingest tool says so plainly if it is missing.
- **Disk**: `data/docs/` for the source PDFs, `data/pages/` for the vector
  pages (443 MB for the whole shelf). `backup-db.sh` should be extended to
  include `data/docs/`; the pages are regenerable from the PDFs and are not
  worth backing up.
- **Deploy**: `scripts/deploy.sh` syncs `dist/`, `bin/pdfstamp`, the library
  bundle and `data/syllabus-catalog.json`. The ingest CLI runs as a separate
  process (never inside the service, so the 600 MB cap is safe): it renders
  the pages to `data/pages/` on the server.
- **Config**: `LIBRARY_DATA_DIR` moves the data tree, `LIBRARY_WEB_DIR` moves
  the built bundle (both default to the working directory),
  `LIBRARY_WATERMARK_SECRET` is the secret behind the watermark tokens (it
  falls back to the bot token). With neither configured, page requests answer
  `503` rather than printing a token anyone could forge from the repository.
- **Preview**: `scripts/preview-library.mjs` serves the built library and
  fakes the API and Telegram, so the app can be looked at in a plain browser
  without a deploy. It stamps the pages with the same code the server uses.

  The subjects come from the committed catalogue and the units from the
  vector pages on disk, so the page count in the preview is the page count
  actually served.
  A hard-coded count is how the practice section went missing from the
  preview once already.

  ```
  PREVIEW_PAGES=<dir> node scripts/preview-library.mjs   # port 8099
  ```

  `<dir>` holds one folder per document, named `<code>-u<unit>`. Add
  `PREVIEW_SEM=21` (and `PREVIEW_DEPT`, `PREVIEW_REG`) to preview another
  semester.

## 12. Build order

| Phase | What lands | Done when |
| --- | --- | --- |
| 1 | catalogue snapshot + parser script + tests | `data/syllabus-catalog.json` lists every R23 CSE subject with its code; the parser re-runs cleanly |
| 2 | session exchange, subject list, no pages yet | a registered student sees their subject list in the mini app; a browser sees nothing; a non-Telegram request gets 401 |
| 3 | ingest CLI, document builder, one subject (DBMS Unit I) | the student reads DBMS Unit I in the app, watermarked |
| 4 | the reader: page window, vector pages, zoom, background clear, anti-copy CSS | scrolling keeps a small page window, backgrounding clears the screen, no text is selectable, no PDF is reachable |
| 5 | bot entry points: `/library`, menu button, `/start library`, channel announcements | one tap from the chat opens the library |
| 6 | abuse detection, admin flags, search | a bulk pull is caught, flagged and visible in the admin panel |
| 7 | the rest of the corpus, assignments, announcements per unit | every live unit in the docs repo is readable by the students who own it |

Phases 1 and 2 are cheap and unblock everything else. Phase 3 is the first
one where a student sees a page.

## 13. Open questions

1. **Unit per document, or one merged PDF per subject?** (This plan says unit
   per document. The earlier plan said one per subject.)
2. **Electives.** OE, PE, HONOURS and MINORS are in the catalogue but not
   derivable from a roll number. v1 excludes them, or the admin marks a
   specific elective for a specific section.
3. **Older batches.** R20, R19, R17 and R13 students: the catalogue has their
   real subject lists, but our library is R23 only. Do they get the R23
   material with a note, or nothing until we cut their regulation?
4. **Past semesters.** Do students see the previous semester's subjects too,
   or only the running one? (v1: running semester only.)
5. **Watermark text (resolved).** The page carries an opaque token derived
   from the Telegram user id and a server secret, not the id or roll itself;
   resolving the token server-side points at one account without printing
   identity data on the page.
6. **Hosting (resolved).** The app is served from
   `checker.tobioffice.online/library/` on the API host, off GitHub Pages, so its
   session cookie is first-party.
