import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from "@tiptap/react";
import type { ConcordCommunity } from "@applesauce/concord";
import { UserName } from "./User";
import { colorFor } from "../helpers/util";
import { useCommunityUserSearch } from "../hooks/use-user-search";
import {
  MentionNode,
  docToText,
  findMentionQuery,
  insertMention,
  messageEditorExtensions,
  textToDoc,
  type MentionOptions,
  type MentionQuery,
} from "../helpers/message-editor";

export interface MessageEditorHandle {
  focus(): void;
  /** Insert text at the caret (e.g. an emoji or `:shortcode:`). */
  insertText(text: string): void;
}

/** A mention as the composer shows it: `@` and the member's name in this community. */
function MentionChip({ node, extension }: NodeViewProps) {
  const { community } = extension.options as MentionOptions;
  return (
    <NodeViewWrapper as="span" className="text-primary bg-primary/15 rounded px-0.5 font-medium" contentEditable={false}>
      @<UserName pubkey={node.attrs.pubkey} community={community} />
    </NodeViewWrapper>
  );
}

const ReactMention = MentionNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(MentionChip, { as: "span" });
  },
});

/**
 * A plain-text message editor whose `nostr:npub…` mentions show as `@name`
 * chips. `value`/`onChange` carry the stored text, so drafts and sent messages
 * keep their NIP-19 links. Typing `@` suggests community members.
 */
export function MessageEditor({
  ref,
  value,
  onChange,
  community,
  placeholder,
  disabled = false,
  submitOnEnter = false,
  onSubmit,
  onEscape,
  autoFocus = false,
  className = "",
  wrapperClassName = "flex-1",
  ariaLabel,
}: {
  ref?: Ref<MessageEditorHandle>;
  value: string;
  onChange: (text: string) => void;
  community?: ConcordCommunity;
  placeholder?: string;
  disabled?: boolean;
  /** Enter calls `onSubmit` and Shift+Enter breaks the line; otherwise Enter starts a new line. */
  submitOnEnter?: boolean;
  onSubmit?: () => void;
  onEscape?: () => void;
  autoFocus?: boolean;
  /** Classes for the editable element (padding, height limits, text size). */
  className?: string;
  /** Classes for the outer box, which also anchors the mention menu. */
  wrapperClassName?: string;
  ariaLabel?: string;
}) {
  const { search } = useCommunityUserSearch(community);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const results = useMemo(() => (mention ? search(mention.query) : []), [mention, search]);
  const open = results.length > 0;
  const activeIndex = Math.min(active, results.length - 1);

  // The latest props and menu state for handlers the editor captured at creation.
  const emitted = useRef(value);
  const latest = useRef({ onChange, onSubmit, onEscape, submitOnEnter, open, results, activeIndex, choose: (_npub: string) => {} });

  const editor = useEditor({
    extensions: messageEditorExtensions(ReactMention.configure({ community })),
    content: textToDoc(value),
    editable: !disabled,
    autofocus: autoFocus ? "end" : false,
    editorProps: {
      attributes: {
        class: `outline-none whitespace-pre-wrap break-words ${className}`,
        role: "textbox",
        "aria-multiline": "true",
        ...(ariaLabel && { "aria-label": ariaLabel }),
      },
      handleKeyDown: (_view, event) => {
        const { open, results, activeIndex, submitOnEnter, onSubmit, onEscape, choose } = latest.current;
        if (open) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            const step = event.key === "ArrowDown" ? 1 : -1;
            setActive((i) => (Math.min(i, results.length - 1) + step + results.length) % results.length);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            choose(results[activeIndex].npub);
            return true;
          }
          if (event.key === "Escape") {
            setMention(null);
            return true;
          }
        }
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && submitOnEnter) {
          onSubmit?.();
          return true;
        }
        if (event.key === "Escape" && onEscape) {
          onEscape();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor }) => {
      const text = docToText(editor);
      emitted.current = text;
      latest.current.onChange(text);
      setMention(findMentionQuery(editor));
      setActive(0);
    },
    onSelectionUpdate: ({ editor }) => setMention(findMentionQuery(editor)),
    onBlur: () => setMention(null),
  }, [community]);

  function choose(npub: string) {
    const query = editor && findMentionQuery(editor);
    if (editor && query) insertMention(editor, query, npub);
    setMention(null);
  }
  latest.current = { onChange, onSubmit, onEscape, submitOnEnter, open, results, activeIndex, choose };

  // Follow outside changes to the stored text (a restored draft, a cleared send).
  useEffect(() => {
    if (!editor || value === emitted.current) return;
    emitted.current = value;
    editor.commands.setContent(textToDoc(value), { emitUpdate: false });
  }, [editor, value]);

  useEffect(() => {
    editor?.setEditable(!disabled, false);
  }, [editor, disabled]);

  useImperativeHandle(ref, () => ({
    focus: () => editor?.commands.focus(),
    insertText: (text) => editor?.chain().focus().insertContent(text).run(),
  }), [editor]);

  return (
    <div className={`relative min-w-0 ${wrapperClassName}`} data-message-editor>
      {open && (
        <ul
          className="absolute left-0 right-0 bottom-full mb-1.5 z-50 max-h-65 overflow-y-auto p-1.5 list-none bg-base-200 border border-base-300 rounded-box shadow-lg"
          role="listbox"
        >
          {results.map((c, i) => (
            <li key={c.pubkey} role="option" aria-selected={i === activeIndex}>
              <button
                type="button"
                className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-left ${
                  i === activeIndex ? "bg-primary text-primary-content" : "hover:bg-base-300"
                }`}
                // Keep editor focus so the caret's @query is still there to replace.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(c.npub)}
              >
                {c.picture ? (
                  <img className="w-6 h-6 rounded-full shrink-0 object-cover" src={c.picture} alt="" />
                ) : (
                  <span
                    className="w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-[10px] font-semibold text-white uppercase"
                    style={{ background: colorFor(c.pubkey) }}
                  >
                    {c.name.slice(0, 2).toUpperCase()}
                  </span>
                )}
                <span className="truncate">{c.name}</span>
                {c.nickname && c.displayName && (
                  <span className="truncate text-xs text-base-content/60">{c.displayName}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!value && placeholder && (
        <div aria-hidden="true" className={`pointer-events-none absolute inset-0 truncate text-base-content/50 ${className}`}>
          {placeholder}
        </div>
      )}
      <EditorContent editor={editor} />
    </div>
  );
}
