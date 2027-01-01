const idle = 'body, aside .row[aria-current="true"]';

function editingReviewField() {
  let field = document.activeElement;
  if (!field?.closest(".pull-view, .review-view, aside .search")) {
    return false;
  }
  while (field.shadowRoot?.activeElement) {
    field = field.shadowRoot.activeElement;
  }
  return field.matches(":read-write");
}

export function editingPullRequest() {
  return (
    editingReviewField() ||
    Boolean(
      document.querySelector(
        ".review-note textarea, .pull-view :is(.pull-confirm[open], .pull-editor, [data-confirming])",
      ),
    )
  );
}

export function reviewInFront() {
  return !document.querySelector("dialog[open], :popover-open, main[inert]");
}

export function focusedCategory() {
  const folder = document.activeElement?.closest<HTMLButtonElement>("aside [data-category]");
  return folder?.dataset["category"];
}

export function isCategoryFocused() {
  return focusedCategory() !== undefined;
}

export function blurStaleSidebar(selected: string) {
  const active = document.activeElement;
  if (
    active instanceof HTMLButtonElement &&
    (isCategoryFocused() || active.matches("aside nav .row")) &&
    active.dataset["id"] !== selected
  ) {
    active.blur();
  }
}

export function focusCategory(folder: HTMLButtonElement) {
  folder.dataset["focus"] = "key";
  folder.focus();
}

function canFocusFrom(selector: string) {
  return !document.querySelector("dialog[open]") && document.activeElement?.matches(selector);
}

export function focusTimeline(button: HTMLButtonElement | null, opening: boolean) {
  if (canFocusFrom(opening ? "*" : "body, .thread-steps *")) {
    button?.focus({ preventScroll: true });
  }
}

interface ComposerFocus {
  force?: boolean;
  selected?: string;
}

export function focusComposer({ force, selected = "" }: ComposerFocus = {}) {
  if (force) {
    blurStaleSidebar(selected);
  } else if (!canFocusFrom(idle)) {
    return;
  }
  document.querySelector<HTMLTextAreaElement>(".entry textarea")?.focus({ preventScroll: true });
}

export function restoreFocus(previous?: Element | null) {
  if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body) {
    previous.focus({ preventScroll: true });
    if (previous === document.activeElement) {
      return;
    }
  }
  focusComposer({ force: true });
}

/** Makes room where the files panel would lie over what opens. */
export function hideFiles() {
  document.querySelector<HTMLElement>("#files")?.hidePopover();
}

/** Virtualized annotation slots can mount before their lines are visible. */
export function focusWhenVisible(control: HTMLElement) {
  if (control.offsetHeight) {
    control.focus({ preventScroll: true });
    return undefined;
  }
  const previous = document.activeElement;
  const observer = new ResizeObserver(() => {
    if (control.offsetHeight) {
      observer.disconnect();
      if (document.activeElement === previous) {
        control.focus({ preventScroll: true });
      }
    }
  });
  observer.observe(control);
  return () => observer.disconnect();
}

export function positionMenu(event: React.ToggleEvent<HTMLDivElement>) {
  if (event.newState !== "open") {
    return;
  }
  const menu = event.currentTarget;
  const button = menu.previousElementSibling;
  if (!button) {
    return;
  }
  const box = button.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, box.left))}px`;
  menu.style.top = `${Math.max(8, Math.min(innerHeight - menu.offsetHeight - 8, box.bottom + 5))}px`;
  menu.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
}

export function menuKeys(e: React.KeyboardEvent<HTMLButtonElement>) {
  const menu = e.currentTarget.parentElement;
  if (!menu) {
    return;
  }
  const items = [...menu.querySelectorAll<HTMLButtonElement>("button:enabled")].filter(
    (b) => b.offsetHeight,
  );
  const i = items.indexOf(e.currentTarget);
  const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
  if (next !== undefined) {
    e.preventDefault();
    items[(next + items.length) % items.length]?.focus();
  }
  if (e.key === "Escape") {
    e.preventDefault();
    closeMenu(menu);
  }
}
export function closeMenu(menu: HTMLElement | null) {
  if (!menu) {
    return;
  }
  menu.hidePopover();
  menu.previousElementSibling?.closest("button")?.focus();
}
