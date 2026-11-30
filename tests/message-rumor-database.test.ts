import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEventTags, openDB } from "nostr-idb/database";
import type { Rumor } from "applesauce-core/helpers/event";
import { MessageRumorDatabase } from "../src/messages/rumor-database";

beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
afterEach(() => vi.unstubAllGlobals());
const message = (id: string, created_at = 1): Rumor => ({
  id, pubkey: "author", kind: 14, created_at, content: "private", tags: [["p", "recipient"]],
});

describe("DM rumor persistence", () => {
  it("reads the previous SDK adapter's wire rows without copying or renaming history", async () => {
    const name = `accordion:dm-rumors:v1:${JSON.stringify(["account", "nip17", "inbox"])}`;
    const legacy = await openDB(name);
    const event = message("legacy");
    await legacy.put("events", { event, tags: getEventTags(event) }, event.id);
    legacy.close();
    const database = new MessageRumorDatabase(name);
    try {
      expect(await database.getEvent(event.id)).toEqual(event);
      expect(await database.getTimeline({ kinds: [14], "#p": ["recipient"] })).toEqual([event]);
      expect(await database.getTimeline({ ids: [event.id], authors: ["someone-else"] })).toEqual([]);
    } finally { await database.close(); }
  });

  it("awaits accepted mutations on close and rejects late writes", async () => {
    const database = new MessageRumorDatabase("test-drain");
    const event = message("accepted");
    const writing = database.add(event);
    const closing = database.close();
    await writing;
    await closing;
    await expect(database.add(message("late"))).rejects.toThrow("closed");
    const reloaded = new MessageRumorDatabase("test-drain");
    try { expect(await reloaded.getEvent(event.id)).toEqual(event); }
    finally { await reloaded.close(); }
  });

  it("keeps filtering limits, deterministic order and accepted deletion across close", async () => {
    const database = new MessageRumorDatabase("test-filtering");
    await Promise.all([database.add(message("b", 2)), database.add(message("a", 2)), database.add(message("old", 1))]);
    expect((await database.getTimeline({ kinds: [14], limit: 2 })).map(({ id }) => id)).toEqual(["a", "b"]);
    expect(await database.getTimeline({ limit: 0 })).toEqual([]);
    const removing = database.removeByFilters({ ids: ["a", "b"] });
    const closing = database.close();
    expect(await removing).toBe(2);
    await closing;
  });
});
