import type {
  HostInfo,
  ProviderId,
  ProviderStatus,
  SessionModel,
} from "../../src/client/client.ts";

/** A call waiting for the test; `settle` with a message rejects it. */
export interface HeldCall {
  call: string;
  settle: (error?: string) => void;
}

export interface ProviderWorld {
  statuses: ProviderStatus[];
  latest: Partial<Record<ProviderId, string>>;
  supported: boolean;
  /** calls wait in `held` while set */
  manual: boolean;
  held: HeldCall[];
  /** calls throw this while set */
  fail: string;
  log: string[];
}

const CLAUDE_MODELS: SessionModel[] = [
  { name: "opus", label: "Fake Opus", id: "fake-opus-1", efforts: ["low", "high"] },
  { name: "haiku", label: "fake-haiku-1", id: "fake-haiku-1", efforts: [] },
  {
    name: "sonnet",
    label: "sonnet",
    id: "claude-sonnet-5-5-20261222-extended-context-preview",
    efforts: [],
  },
];

function gatewayModel(index: number): SessionModel {
  const name = `gateway-model-${index + 1}`;
  return { name, label: name, id: name, efforts: [] };
}

export function providerWorld(changes: Partial<ProviderWorld> = {}): ProviderWorld {
  return {
    statuses: [
      {
        provider: "codex",
        installed: true,
        version: null,
        profiles: [{ id: "codex", models: [] }],
      },
      { provider: "agy", installed: false, version: null, profiles: [] },
      {
        provider: "claude",
        installed: true,
        version: "2.1.0",
        profiles: [
          { id: "claude", models: CLAUDE_MODELS },
          { id: "gateway", models: Array.from({ length: 120 }, (_, i) => gatewayModel(i)) },
        ],
      },
    ],
    latest: { claude: "2.2.0" },
    supported: true,
    manual: false,
    held: [],
    fail: "",
    log: [],
    ...changes,
  };
}

async function settle(world: ProviderWorld, call: string) {
  world.log.push(call);
  const error = world.manual
    ? await new Promise<string>((resolve) => {
        world.held.push({ call, settle: (reason = "") => resolve(reason) });
      })
    : world.fail;
  if (error) {
    throw new Error(error);
  }
}

export function fakeProviders(world: ProviderWorld) {
  return {
    hostInfo: (host: HostInfo): HostInfo => ({
      ...host,
      capabilities: [
        ...host.capabilities.filter((name) => name !== "providerUpdates"),
        ...(world.supported ? ["providerUpdates"] : []),
      ],
    }),
    status: async () => {
      const snapshot = structuredClone(world.statuses);
      await settle(world, "status");
      return snapshot;
    },
    update: async (provider: ProviderId) => {
      await settle(world, `update ${provider}`);
      const status = world.statuses.find((entry) => entry.provider === provider)!;
      status.version = world.latest[provider] ?? status.version;
      return structuredClone(status);
    },
  };
}
