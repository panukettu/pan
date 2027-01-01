import { createContext, useContext, useMemo, useState } from "react";

export function useSlots(dismiss?: () => void) {
  const [heading, setHeading] = useState<HTMLDivElement | null>(null);
  const [tree, setTree] = useState<HTMLDivElement | null>(null);
  const [count, setCount] = useState(0);
  return useMemo(
    () => ({ heading, setHeading, tree, setTree, count, setCount, dismiss }),
    [heading, tree, count, dismiss],
  );
}

export const PullLayout = createContext<ReturnType<typeof useSlots> | null>(null);

export function usePullLayout() {
  const slots = useContext(PullLayout);
  if (!slots) {
    throw new Error("missing pull layout");
  }
  return slots;
}
