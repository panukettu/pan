import { closeMenu, menuKeys, positionMenu } from "./focus.ts";
import { Icon, IconButton } from "./icons.tsx";
import type { ReviewLayout as Layout } from "./review.tsx";

function choices({ split, narrow, toggleSplit, ignore, wrap, thread }: Layout) {
  return [
    ["unified", "unified", !split, () => split && toggleSplit(), false],
    ["split", "split", split, () => !split && toggleSplit(), narrow],
    ["space", "ignore whitespace", ignore.enabled, ignore.toggle, false],
    ["wrap", "wrap lines", wrap.enabled, wrap.toggle, false],
    ["sidebar", "show thread beside", thread.enabled, thread.toggle, false],
  ] as const;
}
export function ReviewSettings({ layout }: { layout: Layout }) {
  return (
    <>
      <IconButton
        label="review settings"
        icon="cog"
        popoverTarget="review-settings"
        className={layout.ignore.enabled ? "ignoring" : undefined}
        title={layout.ignore.enabled ? "review settings · ignoring whitespace" : "review settings"}
      />
      <div
        role="group"
        popover="auto"
        id="review-settings"
        className="tool-panel"
        onToggle={positionMenu}
      >
        <Options layout={layout} />
      </div>
    </>
  );
}

function Options({ layout }: { layout: Layout }) {
  return choices(layout).map(([icon, name, checked, select, disabled]) => (
    <IconButton
      key={name}
      onKeyDown={menuKeys}
      icon={icon}
      label={name}
      aria-pressed={checked}
      disabled={disabled}
      className={icon === "sidebar" ? "review-dock" : undefined}
      onClick={(event) => {
        select();
        closeMenu(event.currentTarget.parentElement);
      }}
    >
      {name}
      {checked && <Icon name="check" size={15} />}
    </IconButton>
  ));
}
