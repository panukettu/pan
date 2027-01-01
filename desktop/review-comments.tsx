import { useContext, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";

import type { ReviewDraft, ReviewEntry } from "./composer-types.ts";
import { IconButton } from "./icons.tsx";
import { Thread } from "./pull-post.tsx";
import { PullContext } from "./pull-session.ts";
import { useCommentable } from "./pull-since.ts";
import { lineLabel, position, type useComments } from "./review-notes.ts";

interface CommentProps {
  draft: ReviewDraft;
  store: ReturnType<typeof useComments>["store"];
}

function removeComment({ draft, store }: CommentProps) {
  const controls = [...document.querySelectorAll<HTMLElement>(".review-note [id]")].filter(
    (el) => el.offsetHeight,
  );
  const index = controls.findIndex((control) => control.id === draft.id);
  const next = controls[index + 1];
  flushSync(() => store.remove(draft.id));
  const target = next && document.getElementById(next.id);
  const diff = document.querySelector<HTMLElement>(".review-code");
  (target ?? diff ?? document.querySelector<HTMLElement>(".review-doc"))?.focus();
}

function cancelEdit({ draft, store }: CommentProps) {
  const { change } = store;
  if (draft.text) {
    change({ ...draft, input: undefined });
  } else {
    removeComment({ draft, store });
  }
}

function editorKey(event: KeyboardEvent, cancel: () => void, save: () => void) {
  if (event.nativeEvent.isComposing) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }
  if (event.key === "Enter" && event.metaKey) {
    event.preventDefault();
    event.stopPropagation();
    save();
  }
}

function Editor({ draft, store }: CommentProps) {
  const { change } = store;
  const [value, setValue] = useState(() => store.input(draft));
  const save = () => {
    if (value.trim()) {
      change({ ...draft, text: value.trim(), input: undefined });
    }
  };
  const cancel = () => cancelEdit({ draft, store });
  return (
    <>
      <textarea
        aria-label="review comment"
        id={draft.id}
        ref={store.focusOnMount}
        rows={3}
        value={value}
        onBlur={() => store.flush()}
        onChange={(event) => {
          setValue(event.target.value);
          store.type(draft.id, event.target.value);
        }}
        onKeyDown={(event) => editorKey(event, cancel, save)}
      />
      <div>
        <button type="button" onClick={save} disabled={!value.trim()}>
          save comment
        </button>
        <IconButton icon="close" label="cancel" onClick={cancel} />
      </div>
    </>
  );
}

function UserNote(props: CommentProps) {
  const { draft, store } = props;
  const { change } = store;
  if (draft.input !== undefined) {
    return <Editor {...props} />;
  }
  return (
    <>
      <p>{draft.text}</p>
      <div>
        <IconButton
          icon="edit"
          label="edit comment"
          id={draft.id}
          ref={store.focusOnMount}
          onClick={() => change({ ...draft, input: draft.text })}
        />
        <IconButton icon="trash" label="delete comment" onClick={() => removeComment(props)} />
      </div>
    </>
  );
}

interface NoteProps {
  note: ReviewEntry;
  store: ReturnType<typeof useComments>["store"];
  outdated?: boolean;
  listed?: boolean;
}

function AgentNote({ note, listed }: Pick<NoteProps, "note" | "listed">) {
  const state = useContext(PullContext);
  const permitted = useCommentable(note);
  if ("thread" in note) {
    return null;
  }
  const allowed = state?.pull?.canComment && !listed && permitted;
  return (
    <>
      <p>{note.text}</p>
      {allowed && (
        <button
          type="button"
          disabled={state.session.locked}
          onClick={(event) => state.session.adopt(event.currentTarget, note, position(note))}
        >
          draft GitHub comment
        </button>
      )}
    </>
  );
}
export function Note({ note, store, outdated, listed }: NoteProps) {
  if ("thread" in note) {
    return <Thread key={String(note.thread.resolved)} thread={note.thread} />;
  }
  return (
    <section className="review-note">
      <div>
        <b>{"quote" in note ? "you" : "agent"}</b>
        <bdi className="trim" title={note.path}>
          {note.path}
        </bdi>
        <span>· {lineLabel(note)}</span>
        {outdated && <strong>outdated</strong>}
      </div>
      {listed && "quote" in note && <pre>{note.quote}</pre>}
      {"quote" in note ? (
        <UserNote draft={note} store={store} />
      ) : (
        <AgentNote note={note} listed={listed} />
      )}
    </section>
  );
}
