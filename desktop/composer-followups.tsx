import { useState } from "react";

import type { Followups, QueuedMessage, QueueUpdate } from "../src/client/client.ts";
import { canSend, isCommand, readOnly, running, submit } from "./composer-logic.ts";
import type { Composer } from "./composer-types.ts";
import type { Workspace } from "./desk.ts";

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

interface EditorProps extends RowProps {
  close: () => void;
}

function Editor({ desk, id, message, position, close }: EditorProps) {
  const [draft, setDraft] = useState(message.text);
  const save = async () => {
    if (await update(desk, { id, messageId: message.id, action: "edit", text: draft })) {
      close();
    }
  };
  return (
    <div className="queued-line">
      <textarea
        aria-label={`Edit follow-up ${position}`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <button type="button" onClick={() => void save()}>
        Save
      </button>
      <button type="button" onClick={close}>
        Cancel
      </button>
    </div>
  );
}

function Message(props: RowProps) {
  const { message, position } = props;
  const [editing, setEditing] = useState(false);
  if (editing) {
    return <Editor {...props} close={() => setEditing(false)} />;
  }
  return (
    <div className="queued-line">
      <span>{position}.</span>
      <span className="queued-text" title={message.text}>
        {message.text}
      </span>
      {Boolean(message.images?.length) && (
        <span title={message.images?.join("\n")}>{message.images?.length} img</span>
      )}
      <button type="button" aria-label={`Edit ${position}`} onClick={() => setEditing(true)}>
        Edit
      </button>
      <MoveButtons {...props} />
    </div>
  );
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
  const { detail, marked } = c.desk.snapshot();
  const busy = running(c) && !isCommand(c.entry.text);
  if (!detail?.followups || marked.length || readOnly(c)) {
    return null;
  }
  const {
    session: { id },
    followups: queue,
  } = detail;
  if (!busy && !queue.messages.length) {
    return null;
  }
  return (
    <section className="followups" aria-label="Follow-ups">
      <Heading c={c} queue={queue} id={id} busy={busy} />
      {queue.messages.map((message, index) => (
        <Message
          key={message.id}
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
