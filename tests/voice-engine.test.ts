import { afterEach, describe, expect, it, vi } from "vitest";
import { Subject } from "rxjs";
import type { ConcordCommunity, Rumor } from "@applesauce/concord";
import { VOICE_PRESENCE_KIND } from "@applesauce/concord/helpers";
import { VoiceEngine } from "../src/voice/engine";
import { VOICE_STALE_MS } from "../src/voice/presence";

afterEach(() => vi.useRealTimers());

function fixture() {
  const ephemeral$ = new Subject<Rumor>();
  const sendEvent = vi.fn().mockResolvedValue("published");
  const community = {
    pubkey: "self",
    getChannel: vi.fn(() => ({ ephemeral$ })),
    messaging: { sendEvent },
  } as unknown as ConcordCommunity;
  return { engine: new VoiceEngine(community), ephemeral$, sendEvent, community };
}

function presence(ms: number, content = "joined", kind = VOICE_PRESENCE_KIND): Rumor {
  return {
    id: String(ms), pubkey: "peer", kind, content,
    created_at: Math.floor(ms / 1000),
    tags: [["ms", String(ms)], ["identity", "peer-sfu"], ["broker", "https://broker.example"]],
  };
}

describe("SDK voice signal adapter", () => {
  it("folds individual live signals, ignores unrelated kinds and expires silent peers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { engine, ephemeral$ } = fixture();
    try {
      const roster = engine.getVoicePresence$("channel");
      ephemeral$.next(presence(Date.now(), "joined", 1));
      expect(roster.value.present).toEqual([]);
      ephemeral$.next(presence(Date.now()));
      expect(roster.value.present[0]).toMatchObject({ author: "peer", identity: "peer-sfu" });
      ephemeral$.next(presence(Date.now() - 1000, "left"));
      expect(roster.value.present).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(VOICE_STALE_MS + 15_000);
      expect(roster.value.present).toEqual([]);
    } finally { engine.dispose(); }
    expect(ephemeral$.observed).toBe(false);
  });

  it("publishes through the messaging facade and reflects its own presence without a relay echo", async () => {
    vi.useFakeTimers();
    const { engine, sendEvent } = fixture();
    try {
      await engine.joinVoice("channel", "self-sfu", "https://broker.example");
      await vi.waitFor(() => expect(engine.getVoicePresence$("channel").value.present).toHaveLength(1));
      expect(sendEvent).toHaveBeenCalledWith("channel", expect.objectContaining({
        kind: VOICE_PRESENCE_KIND, content: "joined",
      }), { ephemeral: true });
      await vi.advanceTimersByTimeAsync(1);
      await engine.leaveVoice("channel");
      expect(engine.getVoicePresence$("channel").value.present).toEqual([]);
      expect(sendEvent).toHaveBeenLastCalledWith("channel", expect.objectContaining({ content: "left" }), { ephemeral: true });
    } finally { engine.dispose(); }
  });
});
