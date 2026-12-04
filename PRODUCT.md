# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Students of NBKRIST** (engineering college; B.Tech, diploma, and M.Tech years, many branches and sections). They check attendance percentage and mid-term marks on their phone, almost always inside the Telegram webview, often right before or between classes, deciding whether they can skip a period.
- **The admin** (project owner, one person). Watches who uses the bot, from where (private chat, group, channel, web app), and whether the system and the college portal are healthy. Uses a desktop browser for the private admin panel.

## Product Purpose

Give students instant, low-friction access to their college attendance and mid-term marks without the slow college portal, and keep them coming back through a playful leaderboard that ranks students by attendance percentage or mid-marks, plus a weekly league: a daily 10-question run, 48-hour friend duels and a section board. A built-in report channel carries problems and app feedback straight to the admin with a trackable issue id (e.g. QIK-0007). The admin keeps the service observable and issues answered. Success means students check in regularly through Telegram, the leaderboard drives engagement, and the admin sees activity, reports, and health at a glance.

## Positioning

The product lives entirely inside Telegram — no install, no separate account — and speaks the college's own language: roll numbers, branch, section, attendance percentage, mid marks. Registered students get one-tap instant commands; everyone else can look up by roll number in chat. A competing app would have to replicate both the portal integration and the chat-native habit.

## Operating Context

- Used one-handed on phones inside the Telegram webview; light/dark surroundings vary.
- Students reason in roll numbers, sections, branches, and percentages; "how much can I bunk?" is the recurring question.
- The leaderboard defaults to the viewer's own section (with a deliberate "All students" widening), is filtered by year, branch, and section, searchable by roll, and ranked by attendance or mid-marks; it shows the viewer's own overall rank, how many students are ranked versus known, and how old the newest and oldest figures are.
- The public leaderboard is anonymized: signed-out visitors get `name: null` rows and roll-only search. A verified Telegram identity gets names and name search; a saved registration's `display_name` overrides the college name for that roll.
- Registration is optional and editable at any time; registered users unlock `/attendance`, `/midmarks`, `/bunk` instant commands and are the only students who can open the library.
- The library is admin-first: the shelf and its tab stay hidden from students until `LIBRARY_ACCESS=all`, and the web shell trusts `/api/config` for that decision. Once open, only registered students see their own subjects.
- Channel membership is the bot gate. There is no daily check-in.
- Reports get an issue id; the admin replies from the admin panel (or `/reply`), and the reply reaches the student on the report page and in Telegram. A report, a follow-up, or an admin reply can carry up to three screenshots (PNG, JPEG or WebP, 5 MB each) that both sides see in the thread.
- All wall-clock times shown anywhere are IST (Asia/Kolkata), 12-hour AM/PM, regardless of the UTC storage.
- Admin panel views: login, Overview (30-day activity pulse, surface split, top actions), Students (searchable table; the drill-down shows the student's quiz history — every attempt, every question with the chosen option, right/wrong, timing and points, sortable by best single-run score or points and filterable by game, date and mistakes), League (the week's boards: every scorer with roll, section, daily runs this week, verification and privacy, the verified-only Section Wars table, and a duel panel with the open queue, this week's finished and expired matches, the day's challenges and the newest matches), Live (10 s feed), Health (90-day uptime for API, database, Redis, college portal), Reports, Chat (the group rule: auto-moderation switches, blocked words, a dry-run check, muted/banned users and the action log). The panel uses the Mini App's Telegram surface: dark ground, grouped surfaces, sentence case, two blues.
- Deployment: one React app is built with Vite and served by Express at `/library/` on the same origin as the API, so the library's session cookie is same-origin there (and `SameSite=None` + `Partitioned` for Telegram Web's cross-site iframe). The status page at `/status` and the admin panel are also served by Express; the bot runs as a systemd service behind nginx. The marketing site remains a separate static surface on GitHub Pages.

## Capabilities and Constraints

- **Capabilities (web surface):** one Telegram Mini App at `/library/` whose first screen is the student's own attendance (overall percentage, subject rows, bunk plan, freshness); a Section Wars banner on that first screen plays today's run inside the app, resumes a run in progress, or takes a finished player to their run history, where every question and answer is listed; the leaderboard and podium with section-scoped default, search, infinite scroll, personal-rank banner, coverage and per-metric freshness; profile/register page, with the player's last ten daily runs (day, correctness, run score and season points) under the saved profile, each opening that run in the history page with every question, chosen answer, timing and the correct answer; issue report form with screenshots, history and admin replies; a hidden league board page (weekly section table with the leading section's top three, and a player table with points and runs this week, paged in as the reader scrolls) and a hidden roll-verification page, both opened from the channel; the library shelf and SVG reader, with a watermarked PDF download and a one-time PC link opened from the bot; public status page (live health, 90-day uptime, plus an Answers canary); password-protected admin panel with the views above. The leaderboard is a rolling register that fills as students check; it prints ranked-vs-known coverage rather than claiming a complete college census. The legacy GitHub Pages mini-app entry points are retired; the marketing site remains separate.
- **Capabilities (league):** `/quiz` plays one 10-question run a day; each question closes after 10 seconds and a late tap scores nothing; a correct answer pays 100 plus up to 50 for speed, and the longest run of consecutive correct answers in a run adds up to a 1.5× bonus on its season points; a player's run draws questions they have never been shown before, and the 200-question bank is grown to keep that true. `/duel` shows the record and turns a finished run into a 48-hour challenge link; `/league` prints the weekly player and section boards. The same daily run is playable inside the Mini App at `/library/#/play`; both surfaces share one attempt per account per IST day, so a run started in one resumes in the other. Section Wars counts each section's best ten verified players, and every player table prints each player's daily runs for the week next to their points. A duel is a separate 48-hour match: it keeps its own win/loss record and awards no season points, so it never adds a run or moves a board. When `GAME_CHANNEL_POSTS=on` the channel carries one live board message: today's top three students, then the week's top three students and top three sections, edited in place as results land, left alone when no number moved, with a button to the full leaderboard page. The daily table is the newcomer's way in: a player who starts today can be on it before the weekly board moves.
- **Capabilities (chat regulation):** the chit-chat and main groups are read by a regulation layer: explicit or 18+ messages are deleted and the sender muted, and a group admin who replies to a member's message with `/ban`, `/mute`, `/kick` or `/purge` removes that member's messages too. The blocked words, mute length and automatic switches are edited in the panel's Chat view; the bot must be a group admin with delete and restrict rights, which is what lets it see every message.
- **Constraints:**
  - The app runs inside the Telegram WebApp SDK; identity comes from signed `initData`, sent in the `X-Telegram-Init-Data` header by the shipped client. Query/body `initData` is accepted for compatibility. The unsigned `userId` development shortcut requires `ALLOW_DEV_IDENTITY=1` or `ENV=test`.
  - The admin panel is served as server-rendered vanilla HTML/CSS/JS from the Express backend; the app is React 19 + Vite + Tailwind; the status page is a single static HTML file. The redesign must fit each surface's existing delivery mechanism.
  - The college portal is plain HTTP and unreliable; data can be missing or stale.
  - League play is one run attempt per registered account per IST day; duels expire in 48 hours; boards name a verified student by their roll (masked when they hid the leaderboard) and an unverified player by their chosen display name, Telegram name or @username, never the portal name.
  - The admin panel path and password come from env vars; if unset, or if the password is shorter than 16 characters in production, the panel is disabled.
- **Undecided / open:** none recorded.

## Brand Commitments

- Keep the product name **NbkristQik**.
- The app, admin panel, status page and stats page follow the Telegram-native visual system in `DESIGN.md` (user decision).

## Evidence on Hand

- Real student data via the college portal: attendance percentages, mid-term marks, roll numbers, names, branch/section/year.
- Real usage data behind the admin panel: activity events, surfaces, action counts, per-student histories.
- Real reports and admin replies already stored in the database.
- No testimonials, press, benchmarks, or marketing assets exist; none may be fabricated.

## Product Principles

1. **Instant by default.** The answer arrives in seconds, inside the chat the student already has open. Every interaction is sized for a phone in a corridor between classes.
2. **Honest data, never invented.** Numbers come from the college portal; when data is stale or missing, the interface says so plainly rather than manufacturing certainty.
3. **Playful competition, not pressure.** The leaderboard celebrates effort and rank; it never shames, and private data (marks, attendance of a named person) is treated with care.
4. **Telegram-native identity.** No accounts, no passwords, no onboarding ceremony for students — who you are in Telegram is who you are here.
5. **The admin sees everything relevant at a glance.** Activity, issues, and health are one screen deep, on a desktop, with real numbers.
