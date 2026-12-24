const idle = 'body, aside .row[aria-current="true"]';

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
