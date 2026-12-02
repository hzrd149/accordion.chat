import type { ConcordChannel } from "@applesauce/concord";
import type { Rumor } from "applesauce-core/helpers";
import { firstValueFrom } from "rxjs";

/** Remove all our prior vote reactions before toggling or changing direction. */
export async function toggleVote(channel: ConcordChannel, target: Rumor, pubkey: string, direction: "+" | "-") {
  const effects = await firstValueFrom(channel.timeline$([{ kinds: [7, 5], authors: [pubkey] }]));
  const deleted = new Set(effects.filter((event) => event.kind === 5)
    .flatMap((event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1])));
  const votes = effects.filter((event) => event.kind === 7 && event.pubkey === pubkey &&
    (event.content === "+" || event.content === "-") && !deleted.has(event.id) &&
    event.tags.filter((tag) => tag[0] === "e").at(-1)?.[1] === target.id);
  const removing = votes.some((event) => event.content === direction);
  for (const vote of votes) await channel.deleteMessage(vote);
  if (!removing) await channel.react(target, direction);
}
