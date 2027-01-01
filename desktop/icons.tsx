import type { ProviderId } from "../src/client/client.ts";

const paths = {
  cog: "M9 3l.6-1h4.8l.6 3 2 1 3-.8 2 4-2.2 2v2l2.2 2-2 4-3-.8-2 1-.6 2.6H9.6L9 19l-2-1-3 .8-2-4 2.2-2v-2L2 9l2-4 3 .8 2-1zM12 8.5a3.5 3.5 0 1 0 .01 0",
  check: "M4 13l5 5L20 6",
  split: "M3 4h18v16H3zM12 4v16M6 9h3m6 5h3",
  unified: "M5 3h14v18H5zM8 8h8M8 12h5M8 16h8",
  wrap: "M3 6h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 16h5",
  space: "M3 9v6h18V9M5 20 19 4",
  note: "M4 3h16v12l-6 6H4zM14 21v-6h6M8 9h7m-3.5-3v6",
  comment: "M3 4h18v13H9l-5 4v-4H3zM8 10h8m-4-4v8",
  conversation: "M3 3h14v11H8l-5 4zM9 17h7l5 4V8h-1",
  commit: "M2 12h5m10 0h5M12 7a5 5 0 1 0 .01 0",
  work: "M3 7h18v13H3zM8 7V4h8v3M3 12q9 3 18 0M12 12v4",
  push: "M4 15v5h16v-5M12 16V3L7 8m5-5 5 5",
  eye: "M2 12q10-16 20 0-10 16-20 0ZM12 9a3 3 0 1 0 .01 0",
  trash: "M3 6h18m-15 0 1 15h10l1-15M9 6V3h6v3m-5 4v7m4-7v7",
  reply: "M10 5 3 11l7 6v-4q8-1 11 6-1-11-11-11Z",
  external: "M14 3h7v7m0-7L10 14M10 5H4v15h15v-6",
  forward: "M5 12h14l-6-6m6 6-6 6",
  person: "M12 3a4 4 0 1 0 .01 0M4 21a8 7 0 0 1 16 0",
  pencilLine: "M3 20h18M5 14 16 3l4 4L9 18H5z",
  rerun: "M4 10a8 8 0 1 1 1 6M4 4v6h6M11 9l5 3-5 3z",
  warning: "M12 3 2 21h20ZM12 9v5m0 3v.2",
  smile: "M12 2a10 10 0 1 0 .01 0M8 9h.1m8 0h.1M8 15q4 4 8 0",
  laugh: "M12 2a10 10 0 1 0 .01 0M7 10l2-2 1 2m4 0 1-2 2 2M7 13h10a5 5 0 0 1-10 0",
  confused: "M12 2a10 10 0 1 0 .01 0M8 9h.1m8 0h.1M8 16q4-3 8-1",
  heart: "M12 21 3 12C-2 5 7 0 12 7c5-7 14-2 9 5Z",
  thumb: "M3 10h4v11H3zM7 11l5-8q4-1 2 6h5q3 0 1 5l-2 6H7",
  rocket: "M7 13Q10 3 21 3q0 11-10 14ZM8 10l-5 1 4-4h3m4 9-1 5 4-4v-3M4 20l3-3M15 8v1",
  party: "M3 21 8 7l9 9ZM6 14l4 4M13 8l2-5m1 8 5-2m-3 5 3 1M9 4V2",
  eyes: "M7 5a4 7 0 1 0 .01 0M17 5a4 7 0 1 0 .01 0M6 11v3m10-3v3",

  merged:
    "M6 8v8M6 8c0 5 5 10 10 10M6 2a3 3 0 1 0 .01 0M6 16a3 3 0 1 0 .01 0M19 15a3 3 0 1 0 .01 0",
  closed: "M5 8v8M5 2a3 3 0 1 0 .01 0M5 16a3 3 0 1 0 .01 0M18 16a3 3 0 1 0 .01 0M14 4l7 7m0-7-7 7",
  draft:
    "M5 8v8M5 2a3 3 0 1 0 .01 0M5 16a3 3 0 1 0 .01 0M18 16a3 3 0 1 0 .01 0M18 12v-.5M18 8v-.5M16 4h-.5M12 4h-.5",
  passing: "M12 2a10 10 0 1 0 .01 0M7 12l3 3 7-7",
  failing: "M12 2a10 10 0 1 0 .01 0M9 9l6 6m-6 0 6-6",
  skipped: "M12 2a10 10 0 1 0 .01 0M5 19 19 5",
  pending: "M12 2a10 10 0 1 0 .01 0M12 6v6l4 2",
  pulls:
    "M5 8v8m0-14a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm0 14a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm14 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm0 0V9a4 4 0 0 0-4-4h-4m3-3-3 3 3 3",
  review: "M5 3h14v18H5zM9 8h6m-3-3v6m-3 5h6",
  up: "M7 14l5-5 5 5",
  flows: "M3 3h7v6H3zM14 15h7v6h-7zM6.5 9v6a3 3 0 0 0 3 3H14M14 6h7m-3-3 3 3-3 3",
  ask: "M3 4h18v13H9l-5 4v-4H3zM8 10h.5m3.5 0h.5m3.5 0h.5",
  consult: "M3 8h17l-4-4M21 16H4l4 4",
  handoff: "M5 18v-4a6 6 0 0 1 6-6h9m-5-5 5 5-5 5",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9.5h.01",
  categories: "M3 6h7l2 2h9v11H3zM3 12h18",
  more: "M5 11h1v2H5zM11.5 11h1v2h-1zM18 11h1v2h-1z",
  file: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4",
  back: "M10 5l-7 7 7 7M3 12h18",
  edit: "m4 16 12-12 4 4L8 20H4zM13 7l4 4",
  archive: "M3 4h18v5H3zM5 9v11h14V9M10 13h4",
  usage: "M5 20v-6m7 6V4m7 16V9",
  commands: "M5 6l6 6-6 6m8 0h7",
  settings: "M3 7h3m5 0h10M3 17h10m5 0h3M6 4.5h5v5H6zM13 14.5h5v5h-5z",
  plus: "M12 5v14M5 12h14",
  search: "M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0",
  sidebar: "M4 4h16v16H4zM10 4v16",
  folder: "M3 6h7l2 2h9v11H3z",
  branch:
    "M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm0 0c0-6 12 0 12-6m0 0a3 3 0 1 0 0-6 3 3 0 1 0 0 6Z",
  send: "M12 20V4m-7 7 7-7 7 7",
  stop: "M6 6h12v12H6z",
  refresh: "M4 10a8 8 0 1 1 1 6M4 4v6h6",
  close: "M6 6l12 12M6 18 18 6",
  shield: "M12 3 4 6v6q0 5 8 9 8-4 8-9V6zM9 12l2 2 4-4",
  down: "M7 10l5 5 5-5",
  codex: "M4 5l7 7-7 7m9-1h7",
  claude: "M12 3v18M3 12h18M6 6l12 12M6 18 18 6",
  agy: "M3 18q3-1 6-10c1-3 5-3 6 0q3 9 6 10",
};

interface IconProps {
  name: keyof typeof paths;
  size?: number;
}
export function Icon({ name, size = 18 }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

interface MarkProps {
  provider: ProviderId;
}
export function Mark({ provider }: MarkProps) {
  return (
    <span className={provider}>
      <Icon name={provider} />
    </span>
  );
}

interface ButtonProps extends React.ComponentProps<"button"> {
  icon: IconProps["name"];
  label: string;
}
export function IconButton({ icon, label, title, children, ...props }: ButtonProps) {
  return (
    <button type="button" aria-label={label} title={title ?? label} {...props}>
      <Icon name={icon} size={16} />
      {children}
    </button>
  );
}
