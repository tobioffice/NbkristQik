import { describe, expect, it } from "vitest";
import {
  hashFor,
  parseRouteHash,
  parseRoutePath,
  takePageLink,
  takeStartParam,
} from "../src/route";

describe("the Gaalipatam routes", () => {
  it("parses the game and the duel", () => {
    expect(parseRoutePath("gaali").section).toBe("gaali");
    const queueRoute = parseRoutePath("duel");
    expect(queueRoute.section).toBe("duel");
    expect(queueRoute.code).toBeUndefined();
    expect(parseRoutePath("duel/ABC123")).toMatchObject({
      section: "duel",
      code: "ABC123",
    });
    expect(hashFor({ section: "duel", issue: null, mine: false })).toBe(
      "#/duel",
    );
    expect(
      hashFor({ section: "duel", issue: null, mine: false, code: "ABC123" }),
    ).toBe("#/duel/ABC123");
    expect(parseRouteHash("#/duel")).toMatchObject({ section: "duel" });
  });

  it("round-trips the pages a bot button can name", () => {
    for (const section of ["gaali", "duel"] as const) {
      const route = { section, issue: null, mine: false };
      expect(parseRouteHash(hashFor(route)).section).toBe(section);
      expect(takePageLink(`https://x/library/?page=${section}`)?.href).toBe(
        `/library/#/${section}`,
      );
    }
  });

  it("folds a challenge startapp into the hash", () => {
    expect(takeStartParam("https://x/library/", "duel_ABC123")?.href).toBe(
      "/library/#/duel/ABC123",
    );
  });

  it("opens the game from the bot's page link", () => {
    expect(takePageLink("https://x/library/?page=gaali")?.href).toBe(
      "/library/#/gaali",
    );
  });
});
