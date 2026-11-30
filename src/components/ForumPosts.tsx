import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquare, Search } from "lucide-react";
import { displaySubject, getSubject } from "@applesauce/concord/helpers";
import type { ChatMessage } from "../chat/fold";
import { formatTime } from "../helpers/util";
import { UserName } from "./User";

export function ForumPosts({
  messages,
  onOpenThread,
  hidden,
  loading = false,
  localEnd = true,
  error,
  onLoadOlder,
  onRetry,
}: {
  messages: ChatMessage[];
  hidden: boolean;
  onOpenThread: (id: string) => void;
  loading?: boolean;
  localEnd?: boolean;
  error?: string;
  onLoadOlder?: () => void;
  onRetry?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("newest");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = end.current;
    if (!element || hidden || loading || localEnd || error || !onLoadOlder) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) onLoadOlder();
    }, { root: element.parentElement, rootMargin: "600px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [hidden, loading, localEnd, error, onLoadOlder, messages, query, filter, sort]);
  const posts = useMemo(() => messages.flatMap((message) => {
    const subject = getSubject(message.raw);
    if (message.deleted || subject === undefined) return [];
    return [{ message, title: displaySubject(subject).trim() || "Untitled post" }];
  }).reverse(), [messages]);

  const search = query.trim().toLocaleLowerCase();
  const visible = posts.filter(({ message, title }) =>
    (filter !== "unanswered" || message.threadReplyCount === 0) &&
    (!search || title.toLocaleLowerCase().includes(search) ||
      (message.edited ?? message.content).toLocaleLowerCase().includes(search)),
  );
  if (sort === "oldest") visible.reverse();
  if (sort === "replies") visible.sort((a, b) => b.message.threadReplyCount - a.message.threadReplyCount);

  return (
    <section aria-label="Forum posts" className={hidden ? "hidden" : "flex min-h-0 flex-1 flex-col px-4 max-sm:px-2"}>
      <div className="flex flex-wrap items-center gap-2 py-3">
        <label className="input min-h-11 min-w-40 flex-1 text-base">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="Search posts" placeholder="Search posts" value={query}
            onChange={(event) => setQuery(event.target.value)} />
        </label>
        <select className="select min-h-11 w-auto text-base" aria-label="Filter posts" value={filter}
          onChange={(event) => setFilter(event.target.value)}>
          <option value="all">All posts</option>
          <option value="unanswered">Unanswered</option>
        </select>
        <select className="select min-h-11 w-auto text-base" aria-label="Sort posts" value={sort}
          onChange={(event) => setSort(event.target.value)}>
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
          <option value="replies">Most replies</option>
        </select>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-3">
        {visible.length === 0 ? (
          <p role="status" className="py-8 text-center text-base text-base-content/60">
            {loading ? "Loading posts…" : posts.length ? "No loaded posts match your filters." : "No posts loaded yet."}
          </p>
        ) : (
          <ul className="divide-y divide-base-300 rounded-box border border-base-300">
            {visible.map(({ message, title }) => (
              <li key={message.id}>
                <button type="button"
                  className="flex w-full flex-wrap items-start gap-x-4 gap-y-2 rounded-box p-4 text-left hover:bg-base-200 focus-visible:outline focus-visible:outline-primary"
                  onClick={() => onOpenThread(message.id)}>
                  <span className="min-w-40 flex-1">
                    <span className="block break-words text-lg font-semibold">{title}</span>
                    <span className="line-clamp-2 break-words text-base text-base-content/80">{message.edited ?? message.content}</span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-base-content/60">
                      <UserName pubkey={message.author} />
                      <time dateTime={new Date(message.ms).toISOString()}>{formatTime(message.ms)}</time>
                    </span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-base text-base-content/70">
                    <MessageSquare size={18} aria-hidden="true" />
                    {message.threadReplyCount} {message.threadReplyCount === 1 ? "reply" : "replies"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <div ref={end} role="status" className="py-3 text-center text-sm text-base-content/60">
          {error ? <>{error} <button type="button" className="btn btn-ghost btn-xs" onClick={onRetry}>Retry</button></>
            : loading ? "Loading older posts…" : localEnd ? "No older messages stored locally." : "Scroll for older posts"}
        </div>
      </div>
    </section>
  );
}
