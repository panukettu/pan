import type { BootstrapRequest, Listener } from "../types.ts";
import type { AppOwner } from "./app-mcp.ts";
import { bootstrapProject, BootstrapRequiredError } from "./bootstrap.ts";

interface Review {
  id: string;
  request: BootstrapRequiredError;
  decide: (approved: boolean) => void;
  result: Promise<boolean>;
}

function pending(request: BootstrapRequiredError): Review {
  let decide!: Review["decide"];
  const result = new Promise<boolean>((resolve) => {
    decide = resolve;
  });
  return { id: crypto.randomUUID(), request, decide, result };
}

export class BootstrapReviews {
  private readonly reviewers = new Map<AbortSignal, Listener>();
  private readonly reviews = new Map<string, Review>();

  private watch({ signal, emit }: AppOwner) {
    if (this.reviewers.has(signal) || signal.aborted) {
      return;
    }
    this.reviewers.set(signal, emit);
    signal.addEventListener(
      "abort",
      () => {
        this.reviewers.delete(signal);
        if (!this.reviewers.size) {
          this.cancel();
        }
      },
      { once: true },
    );
    for (const { id, request } of this.reviews.values()) {
      emit({ type: "bootstrap", id, project: request.project });
    }
  }

  cancel() {
    this.reviewers.clear();
    for (const review of this.reviews.values()) {
      review.decide(false);
    }
  }

  async handle(home: string, input: BootstrapRequest, owner?: AppOwner) {
    if (!owner) {
      throw new Error("Worktree setup requires a live WebSocket");
    }
    if (input.action === "watch") {
      this.watch(owner);
    } else if (input.action === "edit") {
      return bootstrapProject(home, input.cwd, input.json);
    } else {
      const review = [...this.reviews.values()].find((item) => item.id === input.id);
      if (!review || !this.reviewers.has(owner.signal)) {
        throw new Error("Worktree setup review expired");
      }
      review.decide(input.action === "approve");
    }
    return null;
  }

  private async ask(request: BootstrapRequiredError) {
    const existing = this.reviews.get(request.key);
    if (existing) {
      return existing.result;
    }
    if (!this.reviewers.size) {
      throw new Error(request.message);
    }
    return this.show(pending(request));
  }

  private async show(review: Review) {
    const { request, id } = review;
    this.reviews.set(request.key, review);
    const timer = setTimeout(() => review.decide(false), 300_000);
    try {
      for (const emit of this.reviewers.values()) {
        emit({ type: "bootstrap", id, project: request.project });
      }
      return await review.result;
    } finally {
      clearTimeout(timer);
      this.reviews.delete(request.key);
      for (const emit of this.reviewers.values()) {
        emit({ type: "bootstrap", id, project: null });
      }
    }
  }

  private async resolve(home: string, error: unknown) {
    if (!(error instanceof BootstrapRequiredError)) {
      throw error;
    }
    if (!(await this.ask(error))) {
      throw new Error("Worktree setup cancelled");
    }
    error.approve(home);
  }

  async checkout<T>(home: string, run: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await run();
      } catch (error) {
        await this.resolve(home, error);
      }
    }
  }
}
