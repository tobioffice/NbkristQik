import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import Band from "./components/Band";
import BandStampProvider from "./BandStampProvider";
import { SkeletonRows } from "./components/FeedbackStates";
import GameBanner from "./components/GameBanner";
import type { BandStamp } from "./bandStamp";
import ErrorBoundary from "./ErrorBoundary";
import { useBackHandler } from "./backButton";
import { IdentityProvider } from "./identity";
import { useAppConfig } from "./useAppConfig";
import { useTelegramIdentity } from "./useTelegramIdentity";
import { syncTheme } from "./api";
import { haptic, telegramWebApp } from "./telegram";
import type { IssuesRoute } from "./issuesRoute";
import {
  HOME_ROUTE,
  hashFor,
  parseRouteHash,
  takePageLink,
  takeStartParam,
  type Route,
  type Section,
} from "./route";
import ProfileView from "./views/Profile";

// The reader, the issue desk and the register are their own chunks: the first
// screen (the roll form) stays in the entry. Each route chunk is fetched the
// first time its tab opens, not before.
const LibraryView = lazy(() => import("./views/LibraryView"));
const Issues = lazy(() => import("./views/Issues"));
const Leaderboard = lazy(() => import("./Leaderboard"));
// The intake page and the league board are reachable by direct link but have
// no tab of their own.
const PapersPage = lazy(() => import("./views/Papers"));
const GamesBoard = lazy(() => import("./views/GamesBoard"));
const PlayRun = lazy(() => import("./views/PlayRun"));
const Runs = lazy(() => import("./views/Runs"));
const VerifyRoll = lazy(() => import("./views/VerifyRoll"));
// The arcade's two hidden routes: no tab, opened from the home banner or a
// challenge link.
const Gaali = lazy(() => import("./views/Gaali"));
const Duel = lazy(() => import("./views/Duel"));

/**
 * The app: every surface the bot has, on one sheet.
 *
 * The first screen is the roll form. Attendance is answered only in the bot,
 * on purpose: the answer arrives with the bot's ad, and this sheet never
 * becomes a second place to read it. The register can still be browsed here.
 * The band says where you are and the tabs at the foot turn to another
 * section without leaving the sheet.
 *
 * Routes live in the hash, so a reload lands on the same page. Bot buttons
 * name their section in `?page=`, because Telegram replaces the fragment with
 * its own launch data; the shell folds it into the hash at startup:
 *   #/                    the roll form (the first screen)
 *   #/profile             the same form, by name
 *   #/rank                the attendance register
 *   #/games              the league board (hidden, from the channel button)
 *   #/play               today's run (hidden, from the home banner)
 *   #/gaali              the kite evening (hidden, from the home banner)
 *   #/duel               the duel (hidden, from a challenge link)
 *   #/duel/<code>        a challenge room
 *   #/verify             roll verification (hidden, from the channel button)
 *   #/library             the shelf
 *   #/issues              the reporter's own list
 *   #/issues/new          a new report
 *   #/issues/QIK-0007     one conversation
 */

interface SectionEntry {
  section: Section;
  tab: string;
  /** A 24×24 single-stroke path, drawn in the tab rail. */
  icon: string;
}

// The tab order is the order a student needs the app: their roll first (the
// bot's commands depend on it), then the register, then the way to report a
// problem. The shelf is last and appears only when the server opens it.
const SECTIONS: SectionEntry[] = [
  {
    section: "profile",
    tab: "Profile",
    icon: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM5 21a7 7 0 0 1 14 0",
  },
  {
    section: "rank",
    tab: "Ranks",
    icon: "M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4ZM17 5h2a2 2 0 0 1 0 4h-1M7 5H5a2 2 0 0 0 0 4h1",
  },
  {
    section: "issues",
    tab: "Issues",
    icon: "M20 15a2 2 0 0 1-2 2H8l-4 3V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z",
  },
  {
    section: "library",
    tab: "Library",
    icon: "M12 6.5C10 5 7.5 4.5 4 4.5v14c3.5 0 6 .5 8 2 2-1.5 4.5-2 8-2v-14c-3.5 0-6 .5-8 2ZM12 6.5v14",
  },
];

/**
 * The one-time computer-link token, read once at startup. The hook that spends
 * it removes `pc` from the address bar, but the shell keeps it for this app
 * session so the shelf stays allowed until the cookie is in place.
 */
const readPcToken = (): string | undefined => {
  if (typeof window === "undefined") return undefined;
  return new URLSearchParams(window.location.search).get("pc") || undefined;
};

/**
 * The address bar at startup: an explicit `?page=` button first, then a
 * direct link's `start_param`, then the hash. Folding either marker into the
 * hash here (rather than reading it on every render) keeps the hash the only
 * route the shell ever consults, so the next tab tap is not overruled by a
 * stale deep link.
 */
const routeAtStartup = (): Route => {
  if (typeof window === "undefined") return HOME_ROUTE;
  const link =
    takePageLink(window.location.href) ??
    takeStartParam(
      window.location.href,
      telegramWebApp()?.initDataUnsafe?.start_param,
    );
  if (!link) return parseRouteHash(window.location.hash);
  try {
    window.history.replaceState(null, "", link.href);
  } catch {
    // an address bar we cannot rewrite still lands on the right section
  }
  return link.route;
};

/** The band's context line, by section. */
const BAND_SUB: Record<Section, string> = {
  rank: "Leaderboard",
  games: "Section Wars",
  play: "Today's run",
  runs: "Your runs",
  verify: "Verification",
  library: "Library",
  profile: "Student profile",
  papers: "Question papers",
  issues: "Issue reports",
  gaali: "Gaalipatam",
  duel: "Duel",
};

/**
 * The browser tab's name. The sheet keeps the product name everywhere; the
 * arcade's two hidden routes say which game is open, for the desktop browser
 * where the tab shows above the phone-shaped sheet.
 */
const TAB_TITLES: Partial<Record<Section, string>> = {
  gaali: "Gaalipatam · NbkristQik",
  duel: "Duel · NbkristQik",
};

export default function AppShell() {
  const [route, setRoute] = useState<Route>(routeAtStartup);
  const [stamp, setStamp] = useState<BandStamp | null>(null);
  const [immersive, setImmersive] = useState(false);
  const { tgUser, initData } = useTelegramIdentity();
  const appConfig = useAppConfig(tgUser ?? undefined, initData);
  const [pcToken, setPcToken] = useState(readPcToken);
  const [pcOpened, setPcOpened] = useState(false);
  const libraryOpen = appConfig.libraryOpen;

  // A successful exchange spends the token but keeps the shelf allowed for
  // this app session; the cookie is the permission from then on.
  const onPcConsumed = useCallback(() => {
    setPcToken(undefined);
    setPcOpened(true);
  }, []);

  // A valid session cookie opens the shelf through /api/config. A computer
  // link opens it before that first request: the cookie does not exist yet,
  // so the token itself is the permission.
  const libraryAllowed = libraryOpen || Boolean(pcToken) || pcOpened;

  // The shelf is admin-first for now. Its tab exists only when this caller may
  // open it; while the config is loading the safe default is "no", so the
  // shell never offers a shut door.
  const visibleSections = useMemo(
    () =>
      SECTIONS.filter((entry) => entry.section !== "library" || libraryAllowed),
    [libraryAllowed],
  );

  const go = useCallback((next: Route) => {
    haptic.select();
    const hash = hashFor(next);
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute(next);
    setImmersive(false);
  }, []);

  // the address bar is the source of truth: Back, Forward and the bot's deep
  // links all arrive as a hash change
  // The bot bakes the attendance bar strip in the chat background. Report the
  // palette once, and again when the client switches light/dark.
  useEffect(() => {
    const run = () => {
      void syncTheme();
    };
    run();
    const app = telegramWebApp();
    app?.onEvent?.("themeChanged", run);
    return () => app?.offEvent?.("themeChanged", run);
  }, []);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseRouteHash(window.location.hash));
      // a deep link can land mid-reader; the sheet always comes back
      setImmersive(false);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // a new page starts at its top, the way turning a page does
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.section, route.issue, route.mine]);

  // the tab says which screen is open, for the desktop browser's tab
  useEffect(() => {
    document.title = TAB_TITLES[route.section] ?? "NbkristQik";
  }, [route.section]);

  // a deep link into a closed shelf (or a tab left open from before the
  // library shut) puts the reader back on the first screen. replaceState keeps
  // the shuttered page out of the back trail.
  useEffect(() => {
    if (appConfig.loading || route.section !== "library" || libraryAllowed) {
      return;
    }
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${window.location.search}#/`,
    );
    setRoute(HOME_ROUTE);
    setImmersive(false);
  }, [appConfig.loading, libraryAllowed, route.section]);

  // the Telegram arrow walks back out of a section; inside a conversation it
  // goes to the list first, the same trail the buttons walk
  const goHome = useCallback(() => go(HOME_ROUTE), [go]);
  const goBack = useCallback(() => {
    if (route.section === "issues") {
      // a thread and the form both sit on top of the reports list; the list
      // itself is the section's home, so Back leaves the section from there
      if (route.issue || !route.mine) {
        go({ section: "issues", issue: null, mine: true });
        return;
      }
    }
    goHome();
  }, [go, goHome, route.section, route.issue, route.mine]);
  useBackHandler(route.section === "profile" || immersive ? null : goBack);

  const onIssuesRoute = useCallback(
    (next: IssuesRoute) =>
      go({
        section: "issues",
        issue: next.view === "thread" ? next.issue : null,
        mine: next.view === "history",
      }),
    [go],
  );

  return (
    <IdentityProvider>
      <div className="app app--tg">
        <div className="sheet sheet--tg">
          {!immersive && (
            <Band
              sub={BAND_SUB[route.section]}
              stamp={stamp}
              onHome={route.section === "profile" ? undefined : goHome}
            />
          )}

          <BandStampProvider onChange={setStamp}>
            <main className="shell-body">
              {/* Keyed per section: a failure in one tab (most often a lazy
                  chunk that a deploy deleted) must not close the others. A
                  tab switch remounts the boundary fresh. */}
              <ErrorBoundary key={route.section}>
                <Suspense fallback={<PageLoading />}>
                  {route.section === "rank" && <Leaderboard showBand={false} />}
                  {route.section === "games" && <GamesBoard />}
                  {route.section === "play" && <PlayRun />}
                  {route.section === "gaali" && <Gaali />}
                  {route.section === "duel" && (
                    <Duel code={route.code ?? null} />
                  )}
                  {route.section === "runs" && (
                    <Runs selectedRun={route.run ?? null} />
                  )}
                  {route.section === "verify" && <VerifyRoll />}
                  {route.section === "papers" && <PapersSection />}
                  {route.section === "library" && libraryAllowed && (
                    <LibraryView
                      initData={initData}
                      pcToken={pcToken}
                      onPcConsumed={onPcConsumed}
                      onImmersiveChange={setImmersive}
                    />
                  )}
                  {/* A deep link to the shelf paints the loading shape
                      while /api/config decides whether this reader may open
                      it; after the config lands, the redirect above folds a
                      shut door back to the first screen. Without this the
                      band and tab rail frame an empty middle. */}
                  {route.section === "library" &&
                    !libraryAllowed &&
                    appConfig.loading && <PageLoading />}
                  {route.section === "profile" && (
                    <>
                      <GameBanner tgUser={tgUser} initData={initData} />
                      <ProfileSection
                        onReportIssue={() =>
                          go({ section: "issues", issue: null, mine: false })
                        }
                      />
                    </>
                  )}
                  {route.section === "issues" && (
                    <IssuesSection
                      route={{
                        view: route.issue
                          ? "thread"
                          : route.mine
                            ? "history"
                            : "form",
                        issue: route.issue,
                      }}
                      onRoute={onIssuesRoute}
                    />
                  )}
                </Suspense>
              </ErrorBoundary>
            </main>
          </BandStampProvider>

          {!immersive && (
            <nav className="tabbar" aria-label="Sections">
              <div className="tabbar__inner">
                {visibleSections.map((entry) => (
                  <Tab
                    key={entry.section}
                    label={entry.tab}
                    icon={entry.icon}
                    active={route.section === entry.section}
                    onClick={() =>
                      go({
                        section: entry.section,
                        issue: null,
                        // the issue tab opens on the reports list, never an
                        // empty form
                        mine: entry.section === "issues",
                      })
                    }
                  />
                ))}
              </div>
            </nav>
          )}
        </div>
      </div>
    </IdentityProvider>
  );
}

/** One index tab: a drawn icon over a tracked label. */
const Tab = ({
  label,
  icon,
  active,
  onClick,
}: {
  label: string;
  icon: string;
  active: boolean;
  onClick: () => void;
}) => (
  <button
    className="tabbar__item"
    aria-current={active ? "page" : undefined}
    onClick={onClick}
  >
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icon} />
    </svg>
    {label}
  </button>
);

/**
 * A route chunk is on its way. The band and the tab rail stay exactly
 * where they are; only the page shape is drawn, so the tab switch does not
 * move the sheet.
 */
const PageLoading = () => (
  <div className="page" role="status" aria-busy="true" aria-label="Loading">
    <div className="page-body" aria-hidden="true">
      {/* The same grouped rows the register paints once its chunk lands, so
          the first shape is already inset from the edges and does not look
          like a different screen. */}
      <SkeletonRows />
    </div>
  </div>
);

const ProfileSection = ({ onReportIssue }: { onReportIssue: () => void }) => {
  const { tgUser, initData } = useTelegramIdentity();
  return (
    <ProfileView
      tgUser={tgUser}
      initData={initData}
      onReportIssue={onReportIssue}
    />
  );
};

/**
 * The hidden question-paper intake. There is no tab: a bot link opens it by
 * name, the page collects the photos and a subject/exam line, and the private
 * admin list is where the papers are processed.
 */
const PapersSection = () => {
  const { tgUser, initData } = useTelegramIdentity();
  return <PapersPage identity={{ userId: tgUser ?? undefined, initData }} />;
};

const IssuesSection = ({
  route,
  onRoute,
}: {
  route: IssuesRoute;
  onRoute: (route: IssuesRoute) => void;
}) => {
  const { tgUser, initData } = useTelegramIdentity();
  const identity = useMemo(
    () => ({ userId: tgUser ?? undefined, initData }),
    [tgUser, initData],
  );

  if (!tgUser) {
    return (
      <div className="page">
        <div className="page-head">
          <h2 className="page-title">Open this inside Telegram</h2>
          <p className="page-note">
            Reports are tied to your Telegram account. Open the bot and send
            /report to start one.
          </p>
        </div>
      </div>
    );
  }

  const title =
    route.view === "history"
      ? "My reports"
      : route.view === "thread"
        ? "Conversation"
        : "Report an issue";

  return (
    <div className="page">
      <div className="page-head">
        <div className="head-row">
          <h2 className="page-title">{title}</h2>
          {route.view === "history" ? (
            <button
              className="btn-ink btn-sm"
              onClick={() => onRoute({ view: "form", issue: null })}
            >
              New report
            </button>
          ) : route.view === "form" ? (
            <button
              className="btn-outline btn-sm"
              onClick={() => onRoute({ view: "history", issue: null })}
            >
              My reports
            </button>
          ) : null}
        </div>
        {route.view === "form" ? (
          <p className="page-note">
            You'll get an issue id to track it, and the reply lands here and in
            your chat.
          </p>
        ) : null}
      </div>
      <div className="page-body">
        <Issues
          identity={identity}
          route={route}
          onNavigate={onRoute}
          showTitle={false}
        />
      </div>
    </div>
  );
};
