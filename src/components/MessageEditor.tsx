import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from "@tiptap/react";
import type { ConcordCommunity } from "@applesauce/concord";
import { use$ } from "applesauce-react/hooks";
import { ChannelMention } from "./ChannelMention";
import { UserName } from "./User";
import { colorFor } from "../helpers/util";
import { roleColor } from "../helpers/roles";
import { useCommunityUserSearch } from "../hooks/use-user-search";
import {
  MentionNode,
  ChannelMentionNode,
  RoleMentionNode,
  docRoleIds,
  insertRoleMention,
  type RoleMentionAttrs,
  insertChannelMention,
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

function ChannelChip({ node, extension }: NodeViewProps) {
  const { community } = extension.options as MentionOptions;
  return <NodeViewWrapper as="span" contentEditable={false}>
    <ChannelMention community={community} id={node.attrs.id} />
  </NodeViewWrapper>;
}

const ReactChannelMention = ChannelMentionNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ChannelChip, { as: "span" });
  },
});

/** A Role mention chip, tinted with the Role's current colour. */
function RoleChip({ node, extension }: NodeViewProps) {
  const { community } = extension.options as MentionOptions;
  const roles = use$(community?.roles$);
  const color = roleColor(roles?.find((r) => r.role_id === node.attrs.id)?.color);
  return (
    <NodeViewWrapper as="span" contentEditable={false}
      className={`rounded px-0.5 font-medium ${color ? "" : "text-primary bg-primary/15"}`}
      style={color ? { color, backgroundColor: `${color}26` } : undefined}>
      @{node.attrs.name}
    </NodeViewWrapper>
  );
}

const ReactRoleMention = RoleMentionNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(RoleChip, { as: "span" });
  },
});

/** A Role the composer may offer after `@`. */
export interface OfferedRole extends RoleMentionAttrs {
  color?: number;
}

const NO_ROLES: readonly OfferedRole[] = [];
const NO_IDS: readonly string[] = [];

/**
 * Plain-text drafts with atomic profile and channel chips. Profile links stay
 * NIP-19 links; channels serialize as <#id>. Typing @ or # opens local suggestions.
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
  roles = NO_ROLES,
  roleIds = NO_IDS,
}: {
  ref?: Ref<MessageEditorHandle>;
  value: string;
  /** The text, and the Roles its chips mention (for the draft's `roles`). */
  onChange: (text: string, roleIds: string[]) => void;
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
  /** Roles to offer after `@`; leave empty where a message can't carry Role mentions. */
  roles?: readonly OfferedRole[];
  /** The Roles the stored text mentions, so its `@Name`s load as chips. */
  roleIds?: readonly string[];
}) {
  const chipRoles = useMemo(() => roles.filter((r) => roleIds.includes(r.id)), [roles, roleIds]);
  const { search } = useCommunityUserSearch(community);
  const channels = use$(community?.channelViews$);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const results = useMemo(() => {
    if (!mention) return [];
    if (mention.kind === "channel") return (channels ?? [])
      .filter((c) => c.accessible && c.name.toLocaleLowerCase().includes(mention.query.toLocaleLowerCase()))
      .slice(0, 20)
      .map((c) => ({ value: c.channel_id, pubkey: c.channel_id, name: c.name,
        picture: undefined, nickname: undefined, displayName: undefined, role: undefined as OfferedRole | undefined }));
    const q = mention.query.toLocaleLowerCase();
    const roleResults = roles
      .filter((r) => r.name.toLocaleLowerCase().includes(q))
      .slice(0, 5)
      .map((r) => ({ value: `role:${r.id}`, pubkey: `role:${r.id}`, name: r.name, picture: undefined,
        nickname: undefined, displayName: undefined, role: r as OfferedRole | undefined }));
    return [...roleResults, ...search(mention.query).map((c) => ({ ...c, value: c.npub, role: undefined }))];
  }, [mention, search, channels, roles]);
  const open = results.length > 0;
  const activeIndex = Math.min(active, results.length - 1);

  // The latest props and menu state for handlers the editor captured at creation.
  const emitted = useRef(value);
  const latest = useRef({ onChange, onSubmit, onEscape, submitOnEnter, open, results, activeIndex, choose: (_value: string) => {} });

  const editor = useEditor({
    extensions: messageEditorExtensions(
      ReactMention.configure({ community }), ReactChannelMention.configure({ community }), ReactRoleMention.configure({ community })),
    content: textToDoc(value, chipRoles),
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
            choose(results[activeIndex].value);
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
      latest.current.onChange(text, docRoleIds(editor));
      setMention(findMentionQuery(editor));
      setActive(0);
    },
    onSelectionUpdate: ({ editor }) => setMention(findMentionQuery(editor)),
    onBlur: () => setMention(null),
  }, [community]);

  function choose(value: string) {
    const query = editor && findMentionQuery(editor);
    if (editor && query) {
      const role = value.startsWith("role:") ? roles.find((r) => `role:${r.id}` === value) : undefined;
      if (query.kind === "channel") insertChannelMention(editor, query, value);
      else if (role) insertRoleMention(editor, query, role);
      else insertMention(editor, query, value);
    }
    setMention(null);
  }
  latest.current = { onChange, onSubmit, onEscape, submitOnEnter, open, results, activeIndex, choose };

  // Follow outside changes to the stored text (a restored draft, a cleared send), and
  // turn a restored draft's `@Name`s into chips once its Roles are known.
  const chipKey = chipRoles.map((r) => `${r.id}:${r.name}`).join(",");
  const applied = useRef(chipKey);
  useEffect(() => {
    if (!editor || (value === emitted.current && chipKey === applied.current)) return;
    emitted.current = value;
    applied.current = chipKey;
    editor.commands.setContent(textToDoc(value, chipRoles), { emitUpdate: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, value, chipKey]);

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
                onClick={() => choose(c.value)}
              >
                {mention?.kind === "channel" ? <span className="w-6 text-center shrink-0">#</span> : c.role ? (
                  <span className="w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-xs font-semibold text-white"
                    style={{ background: roleColor(c.role.color) ?? "var(--color-primary)" }}>@</span>
                ) : c.picture ? (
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
