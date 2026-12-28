import { FLASH_MS, STREAK, STREAK_MS, milestone, type Milestone } from "../shared/reactions.ts";
import type { TuiEvent } from "./app.ts";
import { REACTION_ART, type MascotMood } from "./mascot-art.ts";
import type { TuiState } from "./state.ts";

export function observe(last: Milestone | null, state: TuiState, event: TuiEvent) {
  if (!state.experimental.mascotReactions || !state.selected) {
    return null;
  }
  const current = last?.scope === state.selected ? last : null;
  return event.type === "pan" && !state.prompts.length
    ? milestone(current, event.event, state.selected, Date.now())
    : current;
}

export function reactionArt(last: Milestone | null, mood: MascotMood, now: number) {
  if (!last || !["happy", "inspecting", "cooking"].includes(mood)) {
    return null;
  }
  const age = now - last.at;
  if (last.flash && age < FLASH_MS) {
    const frames = REACTION_ART[last.flash];
    const ms = FLASH_MS / frames.length;
    const frame = Math.floor(age / ms);
    return { lines: frames[frame], deadline: last.at + (frame + 1) * ms };
  }
  if (mood !== "cooking" && last.count >= STREAK && age < STREAK_MS) {
    const frames = REACTION_ART.streak;
    return { lines: frames[Math.floor(age / 900) % frames.length], deadline: last.at + STREAK_MS };
  }
  return null;
}
