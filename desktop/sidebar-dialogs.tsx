import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { restoreFocus } from "./focus.ts";
import { Icon } from "./icons.tsx";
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

interface MenuAction {
  color?: Tint;
  create?: boolean;
  label: string;
  hint?: string;
  danger?: boolean;
  swatch?: boolean;
  active?: boolean;
  run: () => void;
}

interface Branch {
  label: string;
  submenu: MenuAction[];
}
export type MenuItem = MenuAction | Branch;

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
function place(spec: MenuSpec, maxHeight = innerHeight) {
  const swatches = spec.items.filter((item) => "swatch" in item && item.swatch).length;
  const height = (spec.items.length - swatches) * ITEM_HEIGHT + 10 + (swatches ? 32 : 0);
  return {
    left: Math.max(4, Math.min(spec.x, innerWidth - MENU_WIDTH - 4)),
    top: Math.max(4, Math.min(spec.y, innerHeight - Math.min(height, maxHeight) - 4)),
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
    document.addEventListener("focusin", away, true);
    globalThis.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("focusin", away, true);
      globalThis.removeEventListener("blur", onClose);
    };
  }, [menu, onClose]);
}

function menuKeys(event: React.KeyboardEvent<HTMLDivElement>, onClose: () => void) {
  event.stopPropagation();
  const items = [...event.currentTarget.querySelectorAll("button")].filter(
    (button) => button.closest('[role="menu"]') === event.currentTarget,
  );
  const at = items.findIndex((item) => item.matches(":focus"));
  const step = { ArrowDown: 1, ArrowUp: -1, ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (step) {
    event.preventDefault();
    const next = at === -1 ? Math.min(step, 0) : (at + step) % items.length;
    items.at(next)?.focus();
  } else if (event.key === "Escape" || event.key === "Tab") {
    event.preventDefault();
    onClose();
  }
}

function choose(item: MenuAction, close: () => void) {
  close();
  item.run();
}

interface MenuButtonProps {
  item: MenuAction;
  onClose: () => void;
}

function MenuLabel({ item }: Pick<MenuButtonProps, "item">) {
  return (
    <>
      {" "}
      {item.color && (
        <span className="folder-icon" data-tint={item.color}>
          <Icon name="folder" size={16} />
        </span>
      )}
      {item.create && <Icon name="plus" size={16} />}
      {!item.swatch && <span className="trim">{item.label}</span>}
      {item.color && item.active && (
        <span aria-hidden="true" className="tick">
          ✓
        </span>
      )}
    </>
  );
}

function MenuButton({ item, onClose }: MenuButtonProps) {
  return (
    <button
      type="button"
      role="menuitem"
      data-tint={item.swatch ? item.label : undefined}
      title={item.swatch || item.color ? item.label : undefined}
      aria-label={item.label}
      aria-current={item.active}
      className={item.danger ? "danger" : undefined}
      onClick={() => choose(item, onClose)}
    >
      <MenuLabel item={item} />
      {item.hint && <kbd>{item.hint}</kbd>}
    </button>
  );
}

interface FlyoutProps {
  item: Branch;
  onClose: () => void;
}

function flyoutPosition(anchor: HTMLButtonElement, item: Branch) {
  const box = anchor.getBoundingClientRect();
  const x = box.right + MENU_WIDTH + 4 <= innerWidth ? box.right : box.left - MENU_WIDTH;
  const maxHeight = Math.min(innerHeight - 8, 360);
  const spec = { x, y: box.top - 5, items: item.submenu, label: item.label };
  return { ...place(spec, maxHeight), maxHeight };
}

function openFlyout(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "ArrowRight") {
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.click();
  }
}

function Flyout({ item, onClose }: FlyoutProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);

  return (
    <div
      className="menu-branch"
      role="none"
      onPointerLeave={(event) => deferClose(event.currentTarget, setAnchor)}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          setAnchor(null);
        }
      }}
    >
      <button
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onPointerEnter={(event) => setAnchor(event.currentTarget)}
        onClick={(event) => {
          const button = event.currentTarget;
          setAnchor(button);
          requestAnimationFrame(() => button.nextElementSibling?.querySelector("button")?.focus());
        }}
        onKeyDown={openFlyout}
      >
        {item.label}
        <Icon name="down" size={15} />
      </button>
      {anchor && <FlyoutPanel anchor={anchor} item={item} onClose={onClose} back={setAnchor} />}
    </div>
  );
}

interface PanelProps extends FlyoutProps {
  anchor: HTMLButtonElement;
  back: (value: null) => void;
}

function FlyoutPanel({ anchor, item, onClose, back }: PanelProps) {
  return (
    <div
      role="menu"
      tabIndex={-1}
      aria-label={item.label}
      className="sidebar-menu destinations"
      style={flyoutPosition(anchor, item)}
      onKeyDown={(event) => flyoutKeys(event, onClose, back)}
    >
      {item.submenu.map((action) => (
        <MenuButton
          key={(action.color ? "folder:" : "action:") + action.label}
          item={action}
          onClose={onClose}
        />
      ))}
    </div>
  );
}

function deferClose(branch: HTMLDivElement, close: (value: null) => void) {
  setTimeout(() => {
    if (!branch.matches(":hover") && !branch.querySelector(".destinations:focus-within")) {
      close(null);
    }
  }, 180);
}

function flyoutKeys(
  event: React.KeyboardEvent<HTMLDivElement>,
  onClose: () => void,
  close: (value: null) => void,
) {
  if (event.key !== "ArrowLeft" && event.key !== "Escape") {
    return menuKeys(event, onClose);
  }
  event.stopPropagation();
  event.preventDefault();
  event.currentTarget.parentElement?.querySelector("button")?.focus();
  close(null);
}

/** A context menu at a point: arrows move, enter runs, escape or a click outside closes. */
export function Menu({ spec, onClose }: MenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const node = menu.current;
    node?.querySelector("button")?.focus();
    return () => {
      if (node?.contains(document.activeElement)) {
        restoreFocus(previous);
      }
    };
  }, []);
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
      {spec.items.map((item) =>
        "submenu" in item ? (
          <Flyout key={item.label} item={item} onClose={onClose} />
        ) : (
          <MenuButton key={item.label} item={item} onClose={onClose} />
        ),
      )}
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
