import { memo, useLayoutEffect, useRef } from "react";

import { Mascot, type Mood } from "./mascot.tsx";

type Paint = CanvasRenderingContext2D;

function noise(seed: number) {
  const value = Math.sin(seed * 345.78) * 12_531;
  return value - Math.floor(value);
}

function sky(paint: Paint, hue: string) {
  const sunset = paint.createLinearGradient(0, 0, 0, 85);
  sunset.addColorStop(0, "#151831");
  sunset.addColorStop(0.35, "#393771");
  sunset.addColorStop(0.68, "#9364a0");
  sunset.addColorStop(0.88, "#f99293");
  sunset.addColorStop(1, "#ffbe82");
  paint.fillStyle = sunset;
  paint.fillRect(0, 0, 384, 86);
  paint.fillStyle = `${hue}27`;
  paint.fillRect(0, 0, 384, 86);
}

function stars(paint: Paint) {
  for (let star = 1; star < 150; star += 1) {
    const left = Math.floor(noise(star) * 384);
    const top = Math.floor(noise(-star + 175) * 57);
    paint.fillStyle = star % 4 === 0 ? "#fff6bf" : "#c4caff88";
    paint.fillRect(left, top, 1, 1);
    if (star % 19 === 0) {
      paint.fillRect(left - 1, top, 3, 1);
      paint.fillRect(left, top - 1, 1, 3);
    }
  }
}

function moon(paint: Paint) {
  const halo = paint.createRadialGradient(265, 34, 4, 265, 34, 28);
  halo.addColorStop(0, "#ffbfa644");
  halo.addColorStop(1, "#ffbfa600");
  paint.fillStyle = halo;
  paint.fillRect(237, 6, 56, 56);
  paint.fillStyle = "#ffedba";
  for (let row = -9; row <= 9; row += 1) {
    moonRow(paint, row);
  }
}

function moonRow(paint: Paint, row: number) {
  for (let col = -9; col <= 9; col += 1) {
    if (col ** 2 + row ** 2 <= 86 && (col - 4) ** 2 + (row + 4) ** 2 > 66) {
      paint.fillRect(265 + col, 34 + row, 1, 1);
    }
  }
}

function clouds(paint: Paint) {
  for (let index = 0; index < 26; index += 1) {
    const left = Math.floor(noise(500 + index) * 384);
    const top = 36 + Math.floor(noise(700 + index) * 40);
    cloud(paint, index, left, top);
  }
}

function cloud(paint: Paint, index: number, left: number, top: number) {
  for (let width = 0; width < 34; width += 1) {
    const height = Math.round(
      Math.max(
        0,
        Math.sin(width / 11) * (Math.cos(width / 3 + index) * 2 + 2) + noise(width) * 1.5,
      ),
    );
    paint.fillStyle = "#71599c";
    paint.fillRect(left + width, top - height, 1, height);
    paint.fillStyle = "#ffadb674";
    if (height > 0) {
      paint.fillRect(left + width, top, 1, 1);
    }
  }
}

function fir(paint: Paint, left: number, foot: number, height: number, color: string) {
  paint.fillStyle = color;
  paint.fillRect(left, foot - height, 1, height);
  for (let row = 1; row < height - 2; row += 1) {
    const width = Math.floor((row * 0.22 + 1) * (0.5 + (row % 5) * 0.13));
    const offset = Math.floor(noise(left + row) * 2);
    paint.fillRect(left - width, foot - height + row, width * 2 + offset, 1);
  }
}

function ridges(paint: Paint) {
  for (let col = 0; col < 384; col += 1) {
    const slope = Math.abs(col - 193) / 7;
    const crest = Math.floor(
      80 - slope + Math.sin(col / 11) * 6 + Math.sin(col / 5) * 2 + noise(col) * 2,
    );
    paint.fillStyle = "#735484";
    paint.fillRect(col, crest, 1, 86 - crest);
    paint.fillStyle = "#473f75";
    const hill = Math.floor(84 - slope * 0.72 + Math.cos(col / 13) * 5 + noise(col) * 2);
    paint.fillRect(col, hill, 1, 86 - hill);
    treeline(paint, col, slope);
  }
}

function treeline(paint: Paint, col: number, slope: number) {
  const bank = Math.floor(85 - slope * 0.44 + Math.sin(col / 21) * 2);
  paint.fillStyle = "#292d56";
  paint.fillRect(col, bank, 1, 88 - bank);
  if (col % 2 === 0) {
    fir(paint, col, bank + 1, Math.floor(noise(col + 9) * slope * 0.5) + 3, "#292d56");
  }
}

function water(paint: Paint) {
  const lake = paint.createLinearGradient(0, 86, 0, 121);
  lake.addColorStop(0, "#fa9a9c");
  lake.addColorStop(0.35, "#a36fab");
  lake.addColorStop(1, "#3e508c");
  paint.fillStyle = lake;
  paint.fillRect(0, 86, 384, 40);
  for (let row = 0; row < 23; row += 1) {
    paint.globalAlpha = 0.65 - row / 40;
    const shift = Math.round(noise(row) * 8);
    paint.drawImage(paint.canvas, shift, 85 - row, 375, 1, 0, 86 + row, 375, 1);
  }
  paint.globalAlpha = 1;
}

function ripples(paint: Paint) {
  for (let line = 0; line < 180; line += 1) {
    const left = Math.floor(noise(line + 822) * 384);
    const top = 86 + Math.floor(noise(line + 327) * 29);
    paint.fillStyle = line % 3 === 0 ? "#ffc19985" : "#34355e55";
    paint.fillRect(left, top, Math.floor(noise(line) * 10) + 1, 1);
    if (line % 6 === 0) {
      paint.fillStyle = "#ffe9a8af";
      paint.fillRect(
        255 + Math.floor(noise(line) * 16),
        top,
        Math.floor(noise(line + 8) * 8) + 1,
        1,
      );
    }
  }
}

function cabin(paint: Paint) {
  paint.fillStyle = "#161e3a";
  paint.fillRect(101, 77, 21, 10);
  paint.fillRect(105, 68, 3, 8);
  for (let row = 0; row < 8; row += 1) {
    paint.fillRect(108 - row, 70 + row, 12 + row * 2, 1);
    paint.fillStyle = "#a65a68";
    paint.fillRect(108 - row, 70 + row, 2, 1);
    paint.fillStyle = "#161e3a";
  }
  windows(paint);
}

function windows(paint: Paint) {
  paint.fillStyle = "#ffb562";
  paint.fillRect(104, 80, 3, 4);
  paint.fillRect(108, 80, 3, 4);
  paint.fillRect(117, 79, 2, 5);
  paint.fillStyle = "#ffddbb88";
  for (let row = 0; row < 12; row += 1) {
    paint.fillRect(105 - Math.floor(row * 0.7 + Math.sin(row / 2)), 67 - row, 2, 1);
  }
  paint.fillStyle = "#171e39";
  paint.fillRect(58, 86, 82, 2);
}

function pines(paint: Paint) {
  for (let index = 0; index < 62; index += 1) {
    const edge = index % 2 === 0 ? 1 : -1;
    const left = Math.round(192 + edge * (55 + noise(index + 74) * 142));
    const height = Math.floor((Math.abs(left - 192) - 40) * (0.12 + noise(index) * 0.48));
    fir(paint, left, 99 + (index % 19), height, "#141d39");
  }
}

function shore(paint: Paint, base: string) {
  for (let col = 0; col < 384; col += 1) {
    const top = Math.floor(
      112 + Math.cos(col / 20) * 4 + noise(col) * 3 - (Math.abs(col - 192) / 43) ** 2,
    );
    paint.fillStyle = base;
    paint.fillRect(col, top, 1, 128 - top);
    paint.fillStyle = "#344968";
    paint.fillRect(col, top - 1, 1, 2);
    if (noise(col + 742) > 0.51) {
      flower(paint, col, top);
    }
  }
}
function flower(paint: Paint, col: number, top: number) {
  const stem = Math.floor(noise(col + 32) * 9);
  paint.fillStyle = "#297075";
  paint.fillRect(col, top - stem, 1, stem);
  if (stem > 4) {
    paint.fillStyle = col % 2 === 0 ? "#ffac86" : "#87e6cc";
    paint.fillRect(col - 1, top - stem, 2, 2);
  }
}

interface LakeProps {
  mood: Mood;
  theme: string;
}

function landscape(paint: Paint) {
  const colors = getComputedStyle(document.documentElement);
  sky(paint, colors.getPropertyValue("--blue").trim());
  atmosphere(paint);
  ridges(paint);
  cabin(paint);
  water(paint);
  ripples(paint);
  pines(paint);
  shore(paint, colors.getPropertyValue("--base").trim());
}

let backdrop: { theme: string; canvas: HTMLCanvasElement } | undefined;

function background(theme: string) {
  if (backdrop?.theme === theme) {
    return backdrop.canvas;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 384;
  canvas.height = 128;
  const paint = canvas.getContext("2d");
  if (paint) {
    landscape(paint);
    backdrop = { theme, canvas };
  }
  return canvas;
}

function LakeView({ mood, theme }: LakeProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    canvas.current?.getContext("2d")?.drawImage(background(theme), 0, 0);
  }, [theme]);
  return (
    <div className="scene" aria-hidden="true">
      <div className="lake">
        <canvas width="384" height="128" ref={canvas} />
        <div className="stars" />
        <Mascot mood={mood} />
      </div>
    </div>
  );
}

export const Lake = memo(LakeView);

function atmosphere(paint: Paint) {
  stars(paint);
  moon(paint);
  clouds(paint);
}
