import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { tints, type Tint } from "./sidebar-model.ts";

interface CategoryOption {
  name: string;
  color: Tint;
}
export interface AskSpec {
  title: string;
  value: string;
  placeholder: string;
  /** offered as one-click choices */
  categories?: CategoryOption[];
  /** a secondary button, e.g. "uncategorize" */
  extra?: { label: string; run: () => void };
  submit: (value: string, color?: Tint) => void;
}

interface AskProps {
  spec: AskSpec;
  onClose: () => void;
}

interface PartProps extends AskProps {
  done: (run: () => void) => void;
}

function Choices({ spec, done }: PartProps) {
  if (!spec.categories?.length) {
    return null;
  }
  return (
    <div className="chips" role="group" aria-label="existing">
      {spec.categories.map(({ name, color }) => (
        <button
          key={name}
          data-tint={color}
          type="button"
          onClick={() => done(() => spec.submit(name))}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

function Actions({ spec, done, onClose }: PartProps) {
  const { extra } = spec;
  return (
    <footer>
      {extra && (
        <button type="button" onClick={() => done(extra.run)}>
          {extra.label}
        </button>
      )}
      <button type="button" onClick={onClose}>
        cancel
      </button>
      <button type="submit" className="primary">
        ok
      </button>
    </footer>
  );
}

interface SwatchesProps {
  chosen: Tint;
  onPick: (color: Tint) => void;
}
function Swatches({ chosen, onPick }: SwatchesProps) {
  return (
    <div className="swatches" role="group" aria-label="category color">
      {tints.map((color) => (
        <button
          type="button"
          key={color}
          title={color}
          aria-label={color}
          data-tint={color}
          aria-pressed={chosen === color}
          onClick={() => onPick(color)}
        />
      ))}
    </div>
  );
}

function useDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return dialog;
}

/** A one-line modal prompt, portaled to body so it works with the sidebar hidden. */
export function Ask({ spec, onClose }: AskProps) {
  const dialog = useDialog();
  const [color, setColor] = useState<Tint>("slate");
  const [value, setValue] = useState(spec.value);
  const done = (run: () => void) => {
    onClose();
    run();
  };
  const parts = { spec, onClose, done };
  return createPortal(
    <dialog ref={dialog} className="sidebar-ask" aria-label={spec.title} onClose={onClose}>
      <form
        data-draft={value !== spec.value || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          done(() => spec.submit(value.trim(), color));
        }}
      >
        <h2>{spec.title}</h2>
        <input
          aria-label={spec.title}
          value={value}
          placeholder={spec.placeholder}
          spellCheck={false}
          onChange={(event) => setValue(event.target.value)}
        />
        {spec.categories && !spec.categories.some((option) => option.name === value.trim()) && (
          <Swatches chosen={color} onPick={setColor} />
        )}
        <Choices {...parts} />
        <Actions {...parts} />
      </form>
    </dialog>,
    document.body,
  );
}

export interface MenuItem {
  label: string;
  hint?: string;
  danger?: boolean;
  swatch?: boolean;
  active?: boolean;
  run: () => void;
}

export interface MenuSpec {
  x: number;
  y: number;
  label: string;
  items: MenuItem[];
}

interface MenuProps {
  spec: MenuSpec;
  onClose: () => void;
}

const MENU_WIDTH = 200;
const ITEM_HEIGHT = 31;

/** Where the menu fits on screen: flipped above or left of the point when it would overflow. */
function place(spec: MenuSpec) {
  const height =
    spec.items.filter((item) => !item.swatch).length * ITEM_HEIGHT +
    10 +
    (spec.items.some((item) => item.swatch) ? 32 : 0);
  return {
    left: Math.max(4, Math.min(spec.x, innerWidth - MENU_WIDTH - 4)),
    top: Math.max(4, Math.min(spec.y, innerHeight - height - 4)),
    width: MENU_WIDTH,
  };
}

function useDismiss(menu: React.RefObject<HTMLDivElement | null>, onClose: () => void) {
  useEffect(() => {
    const away = (event: Event) => {
      if (!(event.target instanceof Node && menu.current?.contains(event.target))) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", away, true);
    globalThis.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      globalThis.removeEventListener("blur", onClose);
    };
  }, [menu, onClose]);
}

function menuKeys(event: React.KeyboardEvent<HTMLDivElement>, onClose: () => void) {
  const items = [...event.currentTarget.querySelectorAll("button")];
  const at = items.findIndex((item) => item.matches(":focus"));
  const step = { ArrowDown: 1, ArrowUp: -1, ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (step) {
    event.preventDefault();
    items.at((at + step) % items.length)?.focus();
  } else if (event.key === "Escape" || event.key === "Tab") {
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }
}

function choose(item: MenuItem, close: () => void) {
  close();
  item.run();
}

/** A context menu at a point: arrows move, enter runs, escape or a click outside closes. */
export function Menu({ spec, onClose }: MenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => menu.current?.querySelector("button")?.focus(), []);
  useDismiss(menu, onClose);
  return createPortal(
    <div
      ref={menu}
      role="menu"
      tabIndex={-1}
      aria-label={spec.label}
      className="sidebar-menu"
      style={place(spec)}
      onKeyDown={(event) => menuKeys(event, onClose)}
    >
      {spec.items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          data-tint={item.swatch ? item.label : undefined}
          title={item.swatch ? item.label : undefined}
          aria-label={item.label}
          aria-current={item.active}
          className={item.danger ? "danger" : undefined}
          onClick={() => choose(item, onClose)}
        >
          {!item.swatch && item.label}
          {item.hint && <kbd>{item.hint}</kbd>}
        </button>
      ))}
    </div>,
    document.body,
  );
}

interface ToastProps {
  text: string;
  onDone: () => void;
}

/** A short notice ("archived 2"); one ending in … stays until replaced. */
export function Toast({ text, onDone }: ToastProps) {
  useEffect(() => {
    const timer = setTimeout(onDone, 3200);
    if (!text || text.endsWith("…")) {
      clearTimeout(timer);
    }
    return () => clearTimeout(timer);
  }, [text, onDone]);
  return createPortal(
    <p className="sidebar-notice" role="status" aria-live="polite" hidden={!text}>
      {text}
    </p>,
    document.body,
  );
}
