import { beforeEach, describe, expect, it } from "vitest";
import { mayPushAccount, mayPushStub, shareModeAllows } from "../../../server/centrifuge/share";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import { insertAccount, resetDb } from "../../helpers/db";
import { isolateEnv } from "../../helpers/fake";

describe("share mode", () => {
  isolateEnv();

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
  });

  const cases: Array<[string | null, boolean | null, boolean, boolean]> = [];
  for (const mode of ["public", "selected", "all", null] as const) {
    for (const isPrivate of [true, false, null]) {
      for (const toggle of [true, false]) {
        const expected =
          mode === "all" ? true : mode === "public" ? isPrivate === false : mode === "selected" ? toggle : false;
        cases.push([mode, isPrivate, toggle, expected]);
      }
    }
  }

  it.each(cases)("mode %s, isPrivate %s, toggle %s → %s", async (mode, isPrivate, toggle, expected) => {
    expect(shareModeAllows(mode, { isPrivate, shareToCentrifuge: toggle })).toBe(expected);
    const acct = await insertAccount({ isPrivate, shareToCentrifuge: toggle });
    await setState(STATE_KEYS.shareMode, mode);
    expect(await mayPushAccount(acct.id)).toBe(expected);
  });

  it("merged, banned and parked accounts are never pushed, even as stubs", async () => {
    await setState(STATE_KEYS.shareMode, "all");
    const target = await insertAccount();
    const merged = await insertAccount({ mergedInto: target.id });
    const banned = await insertAccount({ bannedAt: new Date() });
    const parked = await insertAccount({ pendingTypeName: "mastodon" });
    for (const a of [merged, banned, parked]) {
      expect(await mayPushAccount(a.id)).toBe(false);
      expect(await mayPushStub(a.id)).toBe(false);
    }
  });

  it("stubs are allowed whatever the mode", async () => {
    await setState(STATE_KEYS.shareMode, "selected");
    const a = await insertAccount({ shareToCentrifuge: false });
    expect(await mayPushAccount(a.id)).toBe(false);
    expect(await mayPushStub(a.id)).toBe(true);
  });

  it("disabled → nothing is pushable", async () => {
    await setState(STATE_KEYS.shareMode, "all");
    const a = await insertAccount();
    process.env.CENTRIFUGE_ENABLED = "false";
    expect(await mayPushAccount(a.id)).toBe(false);
  });
});
