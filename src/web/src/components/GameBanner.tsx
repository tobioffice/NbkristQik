import { useEffect, useState } from "react";
import { getGameLive, type GameLive } from "../api";
import { istWeekDayLabel, istWeekLabel } from "../format";
import { bannerContent } from "../gameBanner";
import { haptic } from "../telegram";

/**
 * The home screen's banners: the league that is on this week, and the arcade's
 * Sankranti evening.
 *
 * The league banner is one link. A run in play or not yet started opens the
 * play screen inside this app; a finished run opens the runs page, where every
 * question and answer from the run is listed. The banner paints before its
 * answer lands, so the fallback copy is a real invitation for every caller
 * (the play screen resumes a run, shows a finished one, or asks for a roll),
 * and the height is reserved so the page does not jump under the reader. The
 * arcade banner below it is one link too, into the solo evening; it needs no
 * answer, so it paints with the first screen.
 */

const FlagIcon = () => (
  <svg
    aria-hidden="true"
    xmlns="http://www.w3.org/2000/svg"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M6 21V4" />
    <path d="M6 4h10l-2.5 4L16 12H6" />
  </svg>
);

const ChevronIcon = () => (
  <svg
    aria-hidden="true"
    xmlns="http://www.w3.org/2000/svg"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="m9 6 6 6-6 6" />
  </svg>
);

/** The arcade's solo evening, the arcade banner's in-app destination. */
const GAALI_LINK = "#/gaali";

/** The duel, the second arcade banner's in-app destination. */
const DUEL_LINK = "#/duel";

const DuelIcon = () => (
  <svg
    aria-hidden="true"
    xmlns="http://www.w3.org/2000/svg"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M6 2 10 6 6 14 2 6z" />
    <path d="M18 8 21 11 18 17 15 11z" />
    <path d="M6 14v3M18 17v3" />
  </svg>
);

const KiteIcon = () => (
  <svg
    aria-hidden="true"
    xmlns="http://www.w3.org/2000/svg"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 2 19 9l-7 12L5 9z" />
    <path d="M5 9h14M12 2v19" />
  </svg>
);

export const GameBannerView = ({ live }: { live: GameLive | null }) => {
  const content = bannerContent(live);
  const week = live?.weekLabel ?? istWeekLabel();

  const onClick = () => {
    haptic.tap();
  };

  return (
    <div className="game-banner-slot">
      <a className="game-banner" href={content.href} onClick={onClick}>
        <span className="game-banner__icon">
          <FlagIcon />
        </span>
        <span className="game-banner__body">
          <span className="game-banner__title">Section Wars</span>
          <span className="game-banner__line">{content.line}</span>
        </span>
        <span className="game-banner__end">
          <span className="game-banner__week">{week}</span>
          <span className="game-banner__day">{istWeekDayLabel()}</span>
          <span className="game-banner__action">
            {content.action}
            <ChevronIcon />
          </span>
        </span>
      </a>
    </div>
  );
};

/**
 * The second way in on the home screen: the Sankranti evening, in the same
 * single-link row the league banner uses. It sits under the league banner, so
 * the first screen still opens on the league; the arcade is one row below it.
 */
const ArcadeBanner = () => {
  const onClick = () => {
    haptic.tap();
  };

  return (
    <div className="game-banner-slot">
      <a className="game-banner" href={GAALI_LINK} onClick={onClick}>
        <span className="game-banner__icon">
          <KiteIcon />
        </span>
        <span className="game-banner__body">
          <span className="game-banner__title">Gaalipatam</span>
          <span className="game-banner__line">
            Sankranti evening. Cut the rivals&rsquo; strings.
          </span>
        </span>
        <span className="game-banner__end">
          <span className="game-banner__action">
            Play
            <ChevronIcon />
          </span>
        </span>
      </a>
    </div>
  );
};

/**
 * The third way in: a private duel with a friend, in the same single-link row.
 *
 * The challenge code is minted from the queue screen, so the duel screen needs
 * its own door from home; without it the challenge link would arrive at a
 * room its owner could never open.
 */
export const DuelBanner = () => {
  const onClick = () => {
    haptic.tap();
  };

  return (
    <div className="game-banner-slot">
      <a className="game-banner" href={DUEL_LINK} onClick={onClick}>
        <span className="game-banner__icon">
          <DuelIcon />
        </span>
        <span className="game-banner__body">
          <span className="game-banner__title">Duel a friend</span>
          <span className="game-banner__line">
            First clean cut wins. Send a challenge link.
          </span>
        </span>
        <span className="game-banner__end">
          <span className="game-banner__action">
            Duel
            <ChevronIcon />
          </span>
        </span>
      </a>
    </div>
  );
};

/**
 * The banner's data half. Identity arrives after the Telegram SDK does, so the
 * request starts again when it does; an aborted read is a tab switch, not an
 * error. The painted copy stays usable while a new answer is on the way. The
 * arcade banners need no answer, so they render beside the league banner.
 */
export default function GameBanner({
  tgUser,
  initData,
}: {
  tgUser: string | null;
  initData?: string;
}) {
  const [live, setLive] = useState<GameLive | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    getGameLive({ userId: tgUser ?? undefined, initData }, controller.signal)
      .then((answer) => {
        if (!controller.signal.aborted) setLive(answer);
      })
      .catch(() => {
        // A failed read leaves the fallback banner in place: it still opens
        // the run, so there is nothing to report.
      });

    return () => controller.abort();
  }, [tgUser, initData]);

  return (
    <>
      <GameBannerView live={live} />
      <ArcadeBanner />
      <DuelBanner />
    </>
  );
}
