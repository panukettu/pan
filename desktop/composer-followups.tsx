import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { Followups, QueuedMessage, QueueUpdate } from "../src/client/client.ts";
import { addAttachment, EMPTY_DRAFT, type SavedDraft } from "../src/shared/drafts.ts";
import { fromPath } from "./composer-draft.ts";
import { closeEdit, drop, giveBack, restore, setEdit } from "./composer-held.ts";
import { canSend, followupsOf, isCommand, readOnly, running, submit } from "./composer-logic.ts";
import type { Composer, Drafts, QueueEdit } from "./composer-types.ts";
import type { Workspace } from "./desk.ts";
import { focusComposer } from "./focus.ts";

interface RowProps {
  message: QueuedMessage;
  position: number;
  last: boolean;
  id: string;
  desk: Workspace;
}

async function update(desk: Workspace, request: QueueUpdate) {
  try {
    await desk.api.updateQueue(request);
    return true;
  } catch (error) {
    desk.report(error);
    return false;
  }
}

function MoveButtons({ desk, message, position, last, id }: RowProps) {
  const move = (action: "up" | "down" | "remove") =>
    void update(desk, { id, messageId: message.id, action });
  return (
    <>
      <button
        type="button"
        aria-label={`Move ${position} up`}
        disabled={position === 1}
        onClick={() => move("up")}
      >
        ↑
      </button>
      <button
        type="button"
        aria-label={`Move ${position} down`}
        disabled={last}
        onClick={() => move("down")}
      >
        ↓
      </button>
      <button type="button" aria-label={`Remove ${position}`} onClick={() => move("remove")}>
        ×
      </button>
    </>
  );
}

interface EditorProps {
  c: Composer;
  edit: QueueEdit;
  position: number;
  /** false when a session switch brings the editor back */
  opened: boolean;
}

function editorKey(event: KeyboardEvent, save: () => void, close: () => void) {
  if (event.nativeEvent.isComposing) {
    return;
  }
  const enter = event.key === "Enter" && !event.shiftKey && !event.altKey;
  if (enter || event.key === "Escape") {
    event.preventDefault();
    if (enter) {
      save();
    } else {
      close();
    }
  }
}

function useEditor({ c: { desk, store }, edit, opened }: EditorProps) {
  const { id, message, text } = edit;
  const row = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const focusOnOpen = useRef(opened);
  useLayoutEffect(() => {
    if (focusOnOpen.current) {
      field.current?.focus();
    }
  }, []);
  const change = (next: Partial<QueueEdit>) =>
    store.update((all) => setEdit(all, { ...edit, ...next }));
  const close = () => {
    const force = Boolean(row.current?.contains(document.activeElement));
    store.update((all) => closeEdit(all, edit));
    focusComposer({ force });
  };
  const save = async () => {
    change({ saving: true });
    if (await update(desk, { id, messageId: message.id, action: "edit", text })) {
      close();
    } else {
      change({ saving: false });
    }
  };
  return { row, field, change, close, save: () => void save() };
}

function Editor(props: EditorProps) {
  const { text, saving } = props.edit;
  const { row, field, change, close, save } = useEditor(props);
  return (
    <div className="queued-line" ref={row}>
      <textarea
        ref={field}
        aria-label={`Edit follow-up ${props.position}`}
        value={text}
        readOnly={saving}
        onChange={(event) => change({ text: event.target.value })}
        onKeyDown={(event) => !saving && editorKey(event, save, close)}
      />
      <button type="button" disabled={saving} onClick={save}>
        Save
      </button>
      <button type="button" disabled={saving} onClick={close}>
        Cancel
      </button>
    </div>
  );
}

interface MessageProps extends RowProps {
  c: Composer;
}

function Message({ c, ...row }: MessageProps) {
  const { id, message, position } = row;
  const [opened, setOpened] = useState(false);
  const edit = c.store.edits.find((e) => e.id === id && e.message.id === message.id);
  if (edit) {
    return <Editor c={c} edit={edit} position={position} opened={opened} />;
  }
  const open = () => {
    setOpened(true);
    c.store.update((all) => setEdit(all, { id, message, text: message.text, saving: false }));
  };
  return (
    <div className="queued-line">
      <span>{position}.</span>
      <span className="queued-text" title={message.text}>
        {message.text}
      </span>
      {Boolean(message.images?.length) && (
        <span title={message.images?.join("\n")}>{message.images?.length} img</span>
      )}
      <button type="button" aria-label={`Edit ${position}`} onClick={open}>
        Edit
      </button>
      <MoveButtons {...row} />
    </div>
  );
}

function rewritten({ message, text }: QueueEdit) {
  let draft: SavedDraft = { text, attachments: [] };
  for (const path of message.images ?? []) {
    draft = addAttachment(draft, { ...fromPath(path), kind: "image" });
  }
  return draft;
}

function changed({ message, text }: QueueEdit) {
  return Boolean(text.trim()) && text !== message.text;
}

/** Closes the edit of a message that left the queue; a rewrite goes back to the composer. */
function endEdit(all: Drafts, edit: QueueEdit): Drafts {
  if (!all.edits.includes(edit)) {
    return all;
  }
  const closed = closeEdit(all, edit);
  return changed(edit) ? giveBack(closed, { key: edit.id, draft: rewritten(edit) }) : closed;
}

/** A message can leave the queue while it is edited: sent, removed elsewhere or lost with its session. */
function useDepartures({ desk, store, entry }: Composer) {
  const { detail } = desk.snapshot();
  const messages = detail?.followups?.messages;
  const gone = store.edits.filter(
    ({ id, message, saving }) =>
      id === detail?.session.id && !saving && !messages?.some((m) => m.id === message.id),
  );
  const end = useEffectEvent(() => {
    for (const edit of gone) {
      store.update((all) => endEdit(all, edit));
    }
    if (gone.some(changed) && !entry.text.trim()) {
      focusComposer();
    }
  });
  useEffect(() => {
    if (gone.length) {
      end();
    }
  });
}

interface QueueProps {
  c: Composer;
  queue: Followups;
  id: string;
  busy: boolean;
}

function Heading({ c, queue, id, busy }: QueueProps) {
  const count = queue.messages.length;
  return (
    <div className="queued-line">
      {count > 0 && <strong>{count} queued</strong>}
      {queue.paused && (
        <>
          <span className="queued-text" title={queue.paused}>
            Paused · {queue.paused}
          </span>
          <button type="button" onClick={() => void update(c.desk, { id, action: "resume" })}>
            Resume
          </button>
        </>
      )}
      {busy && !queue.paused && <span>Enter queues a follow-up</span>}
      {busy && queue.canSteer && (
        <button type="button" disabled={!canSend(c)} onClick={() => void submit(c, "steer")}>
          Steer
        </button>
      )}
    </div>
  );
}

export function FollowupTray({ c }: { c: Composer }) {
  const { detail } = c.desk.snapshot();
  const queue = followupsOf(c);
  const busy = running(c) && !isCommand(c.entry.text);
  useDepartures(c);
  if (!detail || !queue || readOnly(c)) {
    return null;
  }
  const { id } = detail.session;
  if (!busy && !queue.messages.length) {
    return null;
  }
  return (
    <section className="followups" aria-label="Follow-ups">
      <Heading c={c} queue={queue} id={id} busy={busy} />
      {queue.messages.map((message, index) => (
        <Message
          key={message.id}
          c={c}
          id={id}
          message={message}
          position={index + 1}
          last={index === queue.messages.length - 1}
          desk={c.desk}
        />
      ))}
    </section>
  );
}

interface KeptProps {
  c: Composer;
}

/** Drafts given back while the composer held newer text. */
export function KeptDrafts({ c }: KeptProps) {
  const { key, store } = c;
  const kept = store.kept.filter((held) => held.key === key);
  if (!kept.length) {
    return null;
  }
  return (
    <section className="followups" aria-label="kept drafts">
      {kept.map((held, index) => (
        <div className="queued-line" key={index}>
          <span className="queued-text" title={held.draft.text}>
            {held.draft.text}
          </span>
          <button
            type="button"
            onClick={() => {
              store.update((all) => restore(all, held));
              c.setRecall({ index: -1, stash: EMPTY_DRAFT });
              c.setReview(null);
              focusComposer({ force: true });
            }}
          >
            restore
          </button>
          <button type="button" onClick={() => store.update((all) => drop(all, held))}>
            discard
          </button>
        </div>
      ))}
    </section>
  );
}
