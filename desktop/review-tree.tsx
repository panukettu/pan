import { Fragment, memo, useCallback, useLayoutEffect, useMemo } from "react";
import { createPortal } from "react-dom";

import type { PullFile } from "../src/types.ts";
import { Icon } from "./icons.tsx";
import { usePullLayout } from "./pull-layout.ts";
import { fileLabel } from "./review-data.ts";
import { Counts } from "./review-diff.tsx";
import { modified, moveListFocus } from "./sidebar-ops.ts";

type Tree = Map<string, Tree | PullFile>;
function compact(name: string, tree: Tree): [string, Tree] {
  const first = tree.entries().next().value;
  if (tree.size === 1 && first && first[1] instanceof Map) {
    return compact(name + first[0], first[1]);
  }
  return [name.slice(0, -1), tree];
}
function group(files: PullFile[]) {
  const root: Tree = new Map();
  for (const file of files) {
    let node = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      const key = `${name}/`;
      const existing = node.get(key);
      const child: Tree = existing instanceof Map ? existing : new Map();
      node.set(key, child);
      node = child;
    }
    node.set(file.path, file);
  }
  return root;
}

interface Navigation {
  active: string;
  jump: (id: string) => void;
}

interface GroupProps extends Navigation {
  node: Tree;
}

interface FileProps extends Pick<Navigation, "jump"> {
  file: PullFile;
  current: boolean;
}
function FileName({ path }: Pick<PullFile, "path">) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const end = dot > 0 ? dot : Math.max(0, name.length - 4);
  return (
    <span className="review-path">
      <bdi>{name.slice(0, end)}</bdi>
      <bdi>{name.slice(end)}</bdi>
    </span>
  );
}

function FileButton({ file, current, jump }: FileProps) {
  const name = fileLabel(file);
  return (
    <button
      type="button"
      title={name}
      aria-label={`${file.status} ${name}`}
      aria-current={current}
      onKeyDown={treeKeys}
      onClick={() => jump(file.path)}
    >
      <b data-status={file.status}>{file.status.charAt(0).toUpperCase()}</b>
      <FileName path={file.path} />
      <Counts {...file} />
    </button>
  );
}
const FileRow = memo(FileButton);

function Group({ node, active, jump }: GroupProps) {
  return (
    <>
      {[...node].map(([key, file]) => {
        if (file instanceof Map) {
          const [folder, child] = compact(key, file);
          return (
            <details open key={key}>
              <summary onKeyDown={treeKeys} title={folder}>
                <Icon name="down" size={14} />
                <bdi className="trim">
                  {folder.split(/(?<=\/)/).map((part, index) => (
                    <Fragment key={index}>
                      {part}
                      <wbr />
                    </Fragment>
                  ))}
                </bdi>
              </summary>
              <Group node={child} active={active} jump={jump} />
            </details>
          );
        }
        return <FileRow key={file.path} file={file} current={active === file.path} jump={jump} />;
      })}
    </>
  );
}

interface TreeProps extends Navigation {
  files: PullFile[];
}

interface ReviewTreeProps extends TreeProps {
  sidebar?: boolean;
}

export function ReviewTree({ files, sidebar, ...navigation }: ReviewTreeProps) {
  const root = useMemo(() => group(files), [files]);
  return (
    <nav className="review-tree" aria-label="review files">
      {!sidebar && <h2>files · {files.length}</h2>}
      <Group node={root} {...navigation} />
    </nav>
  );
}

function focusParent(target: HTMLElement) {
  const folder = target.closest("details");
  const parent = target.matches("summary") ? folder?.parentElement?.closest("details") : folder;
  const row = target.closest("section")?.querySelector<HTMLButtonElement>(".row");
  (parent?.querySelector("summary") ?? row)?.focus();
}

function treeKeys(event: React.KeyboardEvent<HTMLElement>) {
  const { currentTarget: target, key } = event;
  if (modified(event) || !event.currentTarget.closest("aside")) {
    return;
  }
  moveListFocus(event);
  if (!["ArrowLeft", "ArrowRight"].includes(key)) {
    return;
  }
  const folder = target.closest("details");
  const expand = key === "ArrowRight";
  if (folder && target.matches("summary") && folder.open !== expand) {
    folder.open = expand;
  } else if (!expand) {
    focusParent(target);
  }
  event.preventDefault();
}

function revealFile(tree: HTMLElement | null) {
  const current = tree?.querySelector<HTMLElement>("[aria-current=true]");
  if (current) {
    for (
      let folder = current.closest("details");
      folder;
      folder = folder.parentElement?.closest("details") ?? null
    ) {
      folder.open = true;
    }
    current.scrollIntoView({ block: "nearest" });
    if (document.activeElement === tree) {
      current.focus({ preventScroll: true });
    }
  }
}

export function PullTree({ files, active, jump }: TreeProps) {
  const { tree, dismiss, setCount } = usePullLayout();
  const preview = !active;
  useLayoutEffect(() => {
    setCount(files.length);
    return () => setCount(0);
  }, [setCount, files.length]);
  const select = useCallback(
    (path: string) => {
      if (!dismiss && preview) {
        tree?.focus({ preventScroll: true });
      }
      dismiss?.();
      jump(path);
    },
    [dismiss, jump, tree, preview],
  );
  useLayoutEffect(() => revealFile(tree), [tree, active, files]);
  if (!tree || !files.length) {
    return null;
  }
  return createPortal(<ReviewTree sidebar files={files} active={active} jump={select} />, tree);
}
