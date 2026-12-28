import { useContext } from "react";

import { ReactionContext, type Reaction, reactionOf } from "./mascot-reactions.ts";

const sprites = {
  happy: {
    palette: "a3e635 76b900 4d7a00 1a1d1a",
    pixels: `111.....111111..
22222.1122222222
..333122222222223
.....122422224223
.....124242242423
.....122222222223
.....224222222423
.....222444444223
......3322222233
........333333..`,
  },
  cooking: {
    palette: "fff3cc e54d24 ffdf72 ff9826 501727 f46716 bd381b",
    pixels: `........1...1....
.......1...1.....
.......1...1.....
........1...1....
222.....333333...
22222.3344444433.
..222334444444446
.....334544445446
.....344454454446
.....344544445446
.....344445544447
.....644451154477
......6644444477.
........777777...`,
  },
  confused: {
    palette: "ffdd55 8142ba f3bdff bd79ff 310e50 904ae4 6129a6",
    pixels: `.................11.
................1..1
...................1
..................1.
222.....333333......
22222.3344444433..1.
..222334554444446...
.....334444455446...
.....344544444446...
.....344544445446...
.....344444544447...
.....644455444477...
......6644444477....
........777777......`,
  },
  sleeping: {
    palette: "95daff 13838b adffe1 43e2c3 16aaab 103457 ff829b 146285",
    pixels: `.................111
..................1.
.................111
..............
222.....333333......
22222.3344444433....
..222334444444445...
.....334444444445...
.....346464464645...
.....344644446445...
.....347746647748...
.....544446644488...
......5544444488....
........888888......`,
  },
  angry: {
    palette: "ff492d ffa556 ff3127 a70a24 55051a ffe965",
    pixels: `.................
.................
.................
.................
222.....222222...
33333.3322222233.
..444331555555133
.....335155551533
.....335655556544
.....335665566544
.....335556655544
.....445565565544
......4433333344.
........444444...`,
  },
};

export type Mood = keyof typeof sprites;

interface MascotProps {
  mood: Mood;
}

export function Mascot({ mood }: MascotProps) {
  const last = useContext(ReactionContext);
  const reaction = reactionOf(last, mood);
  const { palette, pixels } = sprites[mood];
  const rows = pixels.split("\n");
  return (
    <svg
      className={`pan ${mood}`}
      aria-hidden="true"
      viewBox={`0 0 20 ${rows.length}`}
      shapeRendering="crispEdges"
    >
      <g key={reaction && last?.id} className={reaction ?? undefined}>
        {palette.split(" ").map((color, index) => (
          <path key={color} fill={`#${color}`} d={colorPath(rows, String(index + 1))} />
        ))}
        {mood === "happy" && <path className="blink" fill="#76b900" d="M7 3h8v2H7z" />}
        {reaction && <Sparks reaction={reaction} />}
      </g>
    </svg>
  );
}

function colorPath(rows: string[], color: string) {
  return rows
    .flatMap((row, vertical) =>
      row
        .split("")
        .map((pixel, horizontal) => (pixel === color ? `M${horizontal} ${vertical}h1v1h-1z` : "")),
    )
    .join("");
}

interface SparksProps {
  reaction: Reaction;
}

function Sparks({ reaction }: SparksProps) {
  if (reaction === "wince") {
    return (
      <path
        fill="#ff9575"
        d="M7 3h1v1H7zM8 4h1v1H8zM7 5h1v1H7zM14 3h1v1h-1zM13 4h1v1h-1zM14 5h1v1h-1z"
      />
    );
  }
  return (
    <path
      className="sparks"
      fill="#ffda54"
      d="M3 4h1v1h1v1H4v1H3V6H2V5h1zM18 1h1v1h1v1h-1v1h-1V3h-1V2h1zM15 -2h1v1h-1z"
    />
  );
}
