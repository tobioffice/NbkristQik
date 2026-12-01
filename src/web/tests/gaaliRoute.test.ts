import { describe, expect, it } from "vitest";
import {
  hashFor,
  parseRoutePath,
  takePageLink,
  takeStartParam,
} from "../src/route";

describe("the Gaalipatam routes", () => {
  it("parses the game and the duel", () => {
    expect(parseRoutePath("gaali").section).toBe("gaali");
    expect(parseRoutePath("duel/ABC123")).toMatchObject({
      section: "duel",
      code: "ABC123",
    });
    expect(
      hashFor({ section: "duel", issue: null, mine: false, code: "ABC123" }),
    ).toBe("#/duel/ABC123");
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
