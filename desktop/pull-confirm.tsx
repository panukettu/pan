import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { pullName } from "./github.ts";
import { Icon } from "./icons.tsx";
import { usePR } from "./pull-session.ts";

interface Confirmation {
  icon?: React.ComponentProps<typeof Icon>["name"];
  plain?: boolean;
  label: string;
  target: string;
  login: string;
  disabled: boolean;
  confirm: () => void;
  children?: ReactNode;
}
interface Prompt extends Confirmation {
  close: () => void;
}
function PromptDialog({ plain, label, target, login, confirm, close, children }: Prompt) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog className="pull-confirm" aria-label={label} ref={dialog} onCancel={close}>
      <h3>
        {label} as <bdi>{login}</bdi>
      </h3>
      <p>
        <bdi>{target}</bdi>
      </p>
      {children}
      <footer>
        <button type="button" onClick={close}>
          cancel
        </button>
        <button
          type="button"
          className={plain ? undefined : "pull-primary"}
          onClick={() => {
            close();
            confirm();
          }}
        >
          confirm {label}
        </button>
      </footer>
    </dialog>
  );
}

interface ConfirmProps extends Confirmation {
  identity: unknown;
}
export function Confirm({ identity, ...props }: ConfirmProps) {
  const { label, target, login, disabled } = props;
  const [pending, setPending] = useState("");
  const key = JSON.stringify([label, target, login, identity]);
  if (pending && (disabled || pending !== key)) {
    setPending("");
  }
  return (
    <>
      <button
        type="button"
        className={props.plain ? undefined : "pull-primary"}
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={() => setPending(key)}
      >
        {props.icon ? <Icon name={props.icon} size={16} /> : label}
      </button>
      {pending && <PromptDialog {...props} close={() => setPending("")} />}
    </>
  );
}

type PullProps = Omit<ConfirmProps, "login" | "target" | "disabled"> & { disabled?: boolean };
export function PullConfirm(props: PullProps) {
  const { pull, login, session } = usePR();
  return (
    <Confirm
      {...props}
      login={login}
      target={pullName(session.pr)}
      identity={[pull.head, pull.baseBranch, pull.headBranch, props.identity]}
      disabled={props.disabled || session.locked}
    >
      <p>
        <bdi>{pull.headBranch}</bdi> · {pull.head.slice(0, 10)} → <bdi>{pull.baseBranch}</bdi>
      </p>
      {props.children}
    </Confirm>
  );
}
