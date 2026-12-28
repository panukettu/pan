import { mapItem } from "../src/providers/codex/items.ts";
import { wire } from "../src/shared/wire.ts";

export function commandResult(command: string, exitCode: number | null) {
  const item = mapItem(
    wire({
      id: crypto.randomUUID(),
      type: "commandExecution",
      command,
      commandActions: [],
      status: exitCode ? "failed" : "completed",
      exitCode,
      aggregatedOutput: "",
    }),
  );
  if (item?.kind !== "tool") throw new Error("Missing command");
  return item;
}
