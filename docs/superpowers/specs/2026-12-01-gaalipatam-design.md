# Arcade: Gaalipatam

2026-12-01 · design for approval

## Intent

The daily quiz measures knowledge, and a knowledge question can be handed to an
AI assistant. The arcade is the opposite kind of game: the player reads a
moving sky and reacts continuously, which a live model cannot do at a frame a
second. Gaalipatam is a Sankranti kite fight, the one evening these students
know by heart, and it gives the league a second way to compete that is skill,
not recall.

The game is additive. The daily quiz, its chat cards, duels and weekly boards
do not change.

## Goals

- A solo kite fight, 60 seconds, with a daily arcade board.
- A live duel against another student, with matchmaking and a challenge link.
- Every solo run recorded well enough that a scripted run is visible and
  reviewable, even though a determined script cannot be fully blocked on the
  web.
- The game plays inside the existing Mini App and follows `DESIGN.md`.

## Non-goals

- Season points or a place in the weekly league in this pass.
- Blocking scripts. Solo runs are simulated in the browser; detection is the
  answer there, not prevention.
- Audio licensing, sprite art, or a second front end.
- Any second game. This pass is one game, done well.

## Anti-goals

- A game that is a tap-the-dot test with a theme painted on.
- A leaderboard that rewards queue time or a lucky gust.
- A red warning pretending a prompt can stop an AI.
- A live duel that cannot be trusted, or one that feels floaty on a slow
  connection.

## Constraints

- One Node process behind nginx, embedded SQLite, no Redis for room state.
  Live rooms live in memory; results are persisted.
- Identity is signed Telegram `initData`. A WebSocket cannot send the
  `X-Telegram-Init-Data` header, so the duel authenticates on its first frame.
  No identity token in a URL; nginx logs would keep it.
- The live duel needs one nginx change on the host: a `location` block with
  `Upgrade` and `Connection` headers, plus `proxy_read_timeout`. The repo does
  not manage nginx; the pattern is in `docs/DEPLOYMENT.md`.
- `ws` becomes a runtime dependency and belongs in `dependencies`
  (`tests/unit/runtimeDependencies.test.ts` enforces this).
- The Mini App surface follows `DESIGN.md`: dark ground, grouped rows, sentence
  case, two blues, tabular figures, no shadows, safe-area padding.
- The server also serves the static files; a 388px-wide canvas at device pixel
  ratio 2 is the target render size.

## The game

### The sky

Sankranti evening. Dark sky with a moon and stars, a terrace skyline along the
bottom, kites on their strings. Every kite has a fixed anchor point on the
skyline; the string is a quadratic curve that sags with slack and tightens as
the kite pulls away. The player's kite is `#4cb2ff`; rival kites are `#8794a1`;
a hunter or duel opponent is `#f88277`, an outline and a label, never a filled
red field.

### Controls

Drag anywhere on the sky to steer. The kite springs toward the pointer with
inertia, so it lags and overshoots like a kite rather than following a finger
exactly. Wind pushes every kite sideways; gusts push hard.

### A cut: strain against escape

A cut is not a tap. Laying your string across a rival's is only the setup:

- While crossed, strain fills on that rival at a rate set by the kite's speed
  and the line's tension. A gust multiplies it. The player has to keep the kite
  moving to saw.
- At the same time the rival builds its own escape. If its escape fills before
  the strain does, it darts to its own side of the player's line, the strings
  part, and the strain drops.
- Strain fills first: the line snaps, the rival kite tumbles away, and the
  evening scores it.

This is the whole game. Crossing happens easily; holding the saw while a rival
fights it and the player's own kite drifts is the skill.

### The solo evening

- 60 seconds. Two rivals at the start, three at most, spawning in as lines snap.
- A gust every 7–12 seconds, telegraphed a moment before it lands, multiplying
  strain and shoving every kite.
- At 25 seconds a hunter kite goes up. It hunts the player's line and cuts it
  if it wins the strain race; that ends the evening on the spot.
- Streak: consecutive cuts within 6 seconds multiply the score, up to x3.
- Base value: 100 a rival, 150 for a fast one, 250 for the hunter.
- Best of three runs a day counts on the daily arcade board.

Starting values from the playable prototype, all in one tuning object so they
move together:

| Value | Start |
|---|---|
| Round | 60 s |
| Rivals on screen | 2, up to 3 |
| Hunter | at 25 s |
| Gust | every 7–12 s, 1.7 s long, 1.35× strain |
| Saw speed floor | 70 px/s |
| Strain rate | 0.5 + speed/900 + 0.35 × tension, per second |
| Escape rate | 0.5 + 0.3 × progress through the evening, per second |
| Streak window | 6 s |
| Multiplier | 1 + 0.5 × (streak − 1), capped at 3 |

### The duel

First clean cut wins. Two ways in:

- **Quick match.** Join a queue; the server pairs the two oldest waiting
  players. A player who waits 12 seconds is offered the solo evening instead
  and leaves the queue.
- **Challenge link.** A private room keyed by a shareable code. The owner
  waits in the room; a friend opening `https://t.me/<bot>?startapp=gaali_<code>`
  joins it. The room lasts 10 minutes.

The duel is resolved on the server, not by either client: both clients send
their target point, the server runs the same kite simulation for both, and it
decides the cut. This is the one place the transport is continuous state rather
than events. A disconnect gets a 5 second grace, then forfeits.

## Approaches considered

- **What game.** A playable prototype of abstract reaction games (dot grids,
  timing bars) was rejected: it was not engaging. The kite fight was picked for
  the Sankranti hook and because steering a string against an opponent is a
  contest people recognise.
- **Solo authority.** A browser simulation with telemetry (picked) against a
  server simulation. A server simulation makes the solo board provable but puts
  a network round trip between the thumb and the kite, which is exactly the
  feel the game cannot afford. The solo board is low-stakes and separate, so
  the browser simulates and the server validates and flags.
- **Duel authority.** A server simulation (picked) against clients reporting
  their own positions. A live cut is competitive, so it is server-resolved;
  both sides see the same state, and neither can fake a position.
- **Scoring.** A separate arcade board with no season points (picked). Feeding
  the weekly league would reward queue time and disturb a balance already
  tuned.

## Architecture

New code sits beside the existing games, never inside them.

```
src/games/gaalipatam/
  tuning.ts      every constant in the table above
  geometry.ts    string sampling, segment crossing, dodge vectors
  physics.ts     kite spring, wind and gusts
  rules.ts       strain, escape, cut, streak and score
  session.ts     one solo run: start, report, validate, flag
  duel.ts        server-side duel simulation and verdict
  protocol.ts    duel messages shared with the browser
  board.ts       daily board reads
src/api/arcade.ts       solo endpoints and the board
src/api/arcadeLive.ts   duel WebSocket: auth, queue, rooms
src/db/arcade.model.ts  queries for the two arcade tables
src/web/src/views/Gaali.tsx, Duel.tsx
src/web/src/gaali/      canvas drawing: sky, kite, strings, HUD
```

`rules.ts` and `geometry.ts` are pure and shared by the browser and the server.
They are written once and unit-tested once, which is what keeps the solo and
duel copies of the game from drifting.

## Data model

Additive migration (schema version 13). No existing table changes.

```sql
CREATE TABLE arcade_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game TEXT NOT NULL,              -- 'gaalipatam'
  mode TEXT NOT NULL,              -- 'solo'
  user_id INTEGER NOT NULL,
  roll_no TEXT NOT NULL,
  section_key TEXT,
  section_label TEXT,
  day_key TEXT NOT NULL,
  week_key TEXT NOT NULL,
  season TEXT NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  cuts INTEGER NOT NULL DEFAULT 0,
  longest_streak INTEGER NOT NULL DEFAULT 0,
  events TEXT NOT NULL DEFAULT '[]',   -- cut events with timestamps, JSON
  telemetry TEXT NOT NULL DEFAULT '{}',-- pointer sample summary, JSON
  status TEXT NOT NULL DEFAULT 'active',
  flagged INTEGER NOT NULL DEFAULT 0,
  flag_reason TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_arcade_runs_day ON arcade_runs (game, day_key, status, score);
CREATE INDEX idx_arcade_runs_user ON arcade_runs (user_id, game, day_key);

CREATE TABLE arcade_duels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,              -- 'queue' | 'link'
  code TEXT UNIQUE,                -- the challenge code, null for a queue match
  p1_id INTEGER NOT NULL,
  p1_roll TEXT NOT NULL,
  p2_id INTEGER NOT NULL,
  p2_roll TEXT NOT NULL,
  winner_id INTEGER,
  duration_ms INTEGER,
  status TEXT NOT NULL,            -- 'live' | 'done' | 'void'
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_arcade_duels_user ON arcade_duels (p1_id, started_at);
CREATE INDEX idx_arcade_duels_user2 ON arcade_duels (p2_id, started_at);
```

The daily cap is three board-eligible solo runs per IST day, counted from
`arcade_runs` where `status = 'done'`. The board takes the player's best of the
three. A fourth run still plays and is recorded for detection, but it is
unranked. Duels never score on the board; they keep a win/loss record.

## Solo run flow

1. `POST /arcade/solo/start` opens one of the day's runs and returns the run id.
2. The browser plays it; the sky simulation is local, so steering has no
   network in it.
3. `POST /arcade/solo/finish` sends the cut events (time of each cut, rival
   type, strain held) and a pointer summary (sample count, mean and spread of
   crossing holds).
4. The server recomputes the score from the events, checks the run against the
   rules (no more cuts than the round's strain rates allow, events inside the
   round, streak windows consistent), stores it, and flags it if the numbers
   are superhuman.

The server owns the score, not the client. It cannot prove the browser played
honestly, so it does the next best thing: recompute from the events and flag
what a human could not have done.

## Duel protocol

Endpoint `/api/arcade/live` (WebSocket, same origin). JSON frames, 4 KB cap,
5 s to authenticate or the socket closes.

```
client                        server
hello {initData} ───────────▶ ready
queue ──────────────────────▶ queued | matched (room, seed, opponent)
input {x, y, t} ────────────▶                     (15 Hz)
                              snapshot {you, them, strainYou, strainThem, cuts}
                              ...                             (15 Hz)
                              end {winner, duration}
```

- The server ticks the duel simulation at 30 Hz and broadcasts snapshots at
  15 Hz. Clients render between snapshots by interpolation, so a slow
  connection costs smoothness, not fairness.
- The cut is decided by the server's simulation. A client cannot report a cut.
- A `match` frame carries the seed for the sky's wind, so both sides see the
  same gusts.
- A disconnect gets a 5 s grace, then forfeits. Both leaving voids the match.

## Matchmaking and challenge links

- The queue is an in-memory FIFO keyed by user id, deduplicated. The room pairs
  the two oldest waiting players. No bots fill the queue; a 12 s wait offers the
  solo evening.
- A challenge room is keyed by an 8-character code, created with
  `POST /arcade/duel/rooms`, and lasts 10 minutes. The link is
  `https://t.me/<bot>?startapp=gaali_<code>`, folded into `#/duel/<code>` by the
  existing `takeStartParam` grammar. The owner waits; the friend joins; both
  get `matched`. If the owner has left, the friend is told and offered the solo
  evening.

## Detection and the admin

The duel is server-resolved, so the only detection there is disconnect and
abuse limits.

Solo is browser-simulated. At `finish` the server flags a run when any of these
hold; flags are advisory, shown in the admin list, and exclude the run from the
board's top rows without deleting it:

| Check | Rule |
|---|---|
| Cut rate | more cuts than the round's strain rates physically allow |
| Perfect holds | every crossing held to the exact strain threshold |
| Constant input | pointer summary shows no variance in hold time |
| Impossible streak | streak length beyond the window's physical maximum |
| Missing telemetry | a finished run with no pointer samples |

The admin gets one "Arcade" view: flagged runs, newest first, with date, roll,
score, cuts, reasons and the cut timeline. One endpoint,
`GET /api/arcade/admin/flagged`, behind the panel's auth.

## Surfaces

- `#/gaali` — intro, play, result. A hidden route opened from the home banner
  and a bot button, not a new tab.
- `#/duel` and `#/duel/<code>` — the queue and the challenge room.
- The sky is a canvas sized to the page's content column, dark ground, the
  design system's palette, figures in tabular numerals. The HUD is a grouped
  three-cell row: cuts, score, evening.
- The existing `PlayRun` is untouched.

## Testing

- **Unit:** segment crossing and quadratic sampling; strain and escape rates at
  their boundaries; gust timing; streak and score multipliers; dodge vectors
  landing on the correct side of the player's line; the duel simulation with a
  fake clock (mirror image, cut verdict, disconnect); the startapp code grammar.
- **Integration:** supertest over solo start/finish (cap at three, fourth
  unranked, forged cut lists flagged, board excludes flagged); a real `ws` pair
  through the duel endpoint (auth, queue pair, input, snapshot, verdict);
  challenge room join and the owner-gone fallback.
- **Web:** `renderToStaticMarkup` tests for the intro, play and result views,
  following `src/web/tests/playRun.test.ts`.
- `pnpm run verify` before any hand-off. The nginx block is not testable in CI;
  it is checked on the host at deploy.

## Phasing

1. `tuning`, `geometry`, `physics`, `rules` with unit tests.
2. Solo end to end: session and validation, API, view, daily board.
3. Duel: server simulation, WebSocket, queue and challenge rooms, duel view.
4. Detection, the admin Arcade view, entry points and the nginx step.

## Left to the builder

- The final sky art, kite proportions, tail animation and gust streaks.
- The sound design beyond the wind bed and the snap.
- Copy, waiting and result states.
- The admin table layout.
- Tuning after real play; every number lives in `tuning.ts`.
