import { useState, useRef, useLayoutEffect } from "react";

import type { PullRequest, PullRequestDiscussion, CommentRef } from "../src/types.ts";
import type { PullDraft, PullText } from "./composer-types.ts";
import { menuKeys, positionMenu } from "./focus.ts";
import { ReadFailure } from "./github-accounts.tsx";
import { actionTitle } from "./github.ts";
import { Icon, IconButton } from "./icons.tsx";
import { LineButtons, Submit } from "./pull-review.tsx";
import { currentDraft, usePR } from "./pull-session.ts";
import { codeFence, lineLabel } from "./review-notes.ts";

export function Feedback() {
  const { session, failure, login, loading, writing, moved, compare, message } = usePR();
  return (
    <>
      {writing && (
        <div role="status" className="pull-feedback">
          posting as <bdi>{login}</bdi>…
        </div>
      )}
      {failure && <ReadFailure error={failure} login={login} refresh={session.reload} />}
      {message && (
        <div className="pull-feedback" role="status">
          {message}
        </div>
      )}
      {compare && (
        <div className="pull-feedback" role="alert">
          outcome unknown · compare with GitHub
          <button
            type="button"
            disabled={[loading, writing, failure, moved].some(Boolean)}
            onClick={() => session.compared()}
          >
            compared
          </button>
        </div>
      )}
    </>
  );
}

export function NewConversation() {
  const { session, pull } = usePR();
  return (
    pull.canComment && (
      <div>
        <button
          type="button"
          aria-label="new conversation comment"
          title="new conversation comment"
          className="pull-primary"
          onClick={(event) =>
            session.open(event.currentTarget, { kind: "conversation", body: "" }, "conversation")
          }
        >
          <Icon name="comment" size={15} /> comment
        </button>
      </div>
    )
  );
}

interface EditorProps {
  draft: PullDraft;
}
interface SendProps extends EditorProps {
  edit: (action: PullText) => void;
}
function Send({ draft, edit }: SendProps) {
  const { session, login } = usePR();
  const { action } = draft;
  const disabled = session.locked || !action.body.trim();
  if (action.kind === "comment") {
    return <LineButtons draft={draft} />;
  }
  if (action.kind === "submit") {
    return <Submit draft={draft} action={action} edit={edit} />;
  }
  const label =
    action.kind === "edit" ? (
      <>
        save edit as <bdi>{login}</bdi>
      </>
    ) : (
      <>
        post comment as <bdi>{login}</bdi>
      </>
    );
  return (
    <button
      type="button"
      className="pull-primary"
      disabled={disabled}
      title={actionTitle(session.pr, action.kind === "edit" ? "save edit" : "post comment")}
      onClick={() => void session.write(action, draft)}
    >
      {label}
    </button>
  );
}

function canEdit(ref: CommentRef, pull: PullRequest, discussion?: PullRequestDiscussion) {
  if (ref.type === "line") {
    return discussion?.threads.some((t) =>
      t.comments.some((c) => c.ref.id === ref.id && c.canEdit),
    );
  }
  return pull.timeline.some(
    (event) => "comment" in event && event.comment.ref.id === ref.id && event.comment.canEdit,
  );
}
function allowed({ action }: PullDraft, pull: PullRequest, discussion?: PullRequestDiscussion) {
  if (action.kind === "edit") {
    return canEdit(action.comment, pull, discussion);
  }
  if (action.kind === "submit") {
    return pull.verdicts.length > 0;
  }
  if (action.kind === "comment" && "thread" in action.on) {
    const { thread } = action.on;
    return discussion?.threads.some((t) => t.id === thread && t.canReply);
  }
  return pull.canComment;
}

function useEditor({ draft }: EditorProps) {
  const { session, pull, discussion, writing } = usePR();
  const [action, setAction] = useState(
    () => (session.drafts.saved.drafts.find((d) => d.id === draft.id) ?? draft).action,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => input.current?.focus(), [draft]);
  const edit = (next: PullText) => {
    setAction(next);
    session.drafts.update({ ...draft, action: next });
  };
  const change = (body: string) => edit({ ...action, body });
  const editable = currentDraft(draft, pull) && allowed(draft, pull, discussion);
  const insert = () => {
    const el = input.current;
    if (!el) {
      return;
    }
    const fence = codeFence(draft.suggestion ?? "");
    const prefix = el.selectionStart ? "\n\n" : "";
    el.setRangeText(
      `${prefix + fence}suggestion\n${draft.suggestion}\n${fence}`,
      el.selectionStart,
      el.selectionEnd,
      "end",
    );
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.focus();
  };
  return { session, action, input, insert, editable, writing, change, edit };
}
type ToolsProps = ReturnType<typeof useEditor> & EditorProps;
function Editor({ draft }: EditorProps) {
  const tools = useEditor({ draft });
  const { session, input, action, editable, writing, change } = tools;
  return (
    <div role="group" className="pull-editor">
      <div className="pull-author">
        GitHub · <DraftLabel draft={draft} /> · {draft.head.slice(0, 8)}
      </div>
      <textarea
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            session.show();
          }
        }}
        aria-label="GitHub draft"
        rows={3}
        ref={input}
        value={action.body}
        readOnly={!editable || writing}
        onChange={(event) => change(event.target.value)}
      />
      <EditorTools {...tools} draft={draft} />
    </div>
  );
}
function EditorTools({ draft, action, insert, writing, editable, session, edit }: ToolsProps) {
  return (
    <div className="pull-actions">
      {editable && draft.suggestion !== undefined && (
        <IconButton icon="review" label="insert suggestion" disabled={writing} onClick={insert} />
      )}
      <IconButton
        icon="trash"
        label="clear draft"
        disabled={writing}
        onClick={() => session.forget(draft)}
      />
      <IconButton icon="close" label="close draft" onClick={() => session.show()} />
      {editable && <Send draft={{ ...draft, action }} edit={edit} />}
    </div>
  );
}
export function DraftBar() {
  const { editor, session } = usePR();
  useLayoutEffect(() => {
    if (!editor) {
      session.restoreFocus();
    }
  }, [editor, session]);
  return editor && <Editor key={editor.id} draft={editor} />;
}
function DraftLabel({ draft }: EditorProps) {
  const { action } = draft;
  if (action.kind === "comment" && "line" in action.on) {
    return (
      <>
        <bdi>{action.on.path}</bdi> · {lineLabel(action.on)}
      </>
    );
  }
  if (action.kind === "comment" && "thread" in action.on) {
    return (
      <>
        reply · <bdi>{draft.label}</bdi>
      </>
    );
  }
  return <bdi>{draft.label}</bdi>;
}
function DraftName({ draft }: EditorProps) {
  return (
    <>
      {" "}
      {draft.head.slice(0, 8)}
      {draft.base && (
        <>
          {" "}
          · <bdi>{draft.base}</bdi>
        </>
      )}{" "}
      · <DraftLabel draft={draft} />
    </>
  );
}
interface DraftItemProps extends EditorProps {
  show: (draft: PullDraft) => void;
}

function DraftItem({ draft, show }: DraftItemProps) {
  const { writing } = usePR();
  return (
    <button
      type="button"
      onKeyDown={menuKeys}
      disabled={writing}
      onClick={(event) => {
        event.currentTarget.parentElement?.hidePopover();
        show(draft);
      }}
    >
      <DraftName draft={draft} />
    </button>
  );
}

export function DraftsMenu() {
  const { session } = usePR();
  const { drafts } = session.drafts.saved;
  const menu = useRef<HTMLButtonElement>(null);
  const show = (draft: PullDraft) => session.show(draft, menu.current ?? undefined);
  if (!drafts.length) {
    return null;
  }
  return (
    <>
      <IconButton
        icon="edit"
        label={`drafts · ${drafts.length}`}
        ref={menu}
        popoverTarget="pull-drafts"
      >
        {drafts.length}
      </IconButton>
      <div
        popover="auto"
        className="pull-drafts tool-panel"
        id="pull-drafts"
        onToggle={positionMenu}
      >
        {drafts.map((draft) => (
          <DraftItem key={draft.id} draft={draft} show={show} />
        ))}
      </div>
    </>
  );
}
