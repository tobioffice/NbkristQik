/**
 * The duel's way in until its room lands.
 *
 * The route is already honest: a challenge link folds into `#/duel/<code>`, so
 * this body names the game and the room code the link carried and offers the
 * evening that is playable today. Task 11 replaces this body with the live
 * room; the shell lazy-loads this module, so the room's code stays out of the
 * entry chunk exactly where every hidden route's code lives.
 */
export default function Duel({ code }: { code: string | null }) {
  return (
    <div className="page">
      <div className="page-head">
        <h2 className="page-title">Duel</h2>
        <p className="page-note">
          {code
            ? `Challenge ${code}. First clean cut wins.`
            : "First clean cut wins."}
        </p>
      </div>
      <div className="page-body">
        <div className="form-block">
          <a className="btn-outline w-full" href="#/gaali">
            Fly the evening
          </a>
        </div>
      </div>
    </div>
  );
}
