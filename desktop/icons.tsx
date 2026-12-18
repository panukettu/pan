import type { ProviderId } from "../src/client/client.ts";

const paths = {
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
