import type {
  HostInfo,
  ProviderId,
  ProviderStatus,
  SessionModel,
} from "../../src/client/client.ts";

export interface ProviderWorld {
  statuses: ProviderStatus[];
  latest: Partial<Record<ProviderId, string>>;
  supported: boolean;
  /** calls wait while set */
  hold: boolean;
  /** calls throw this while set */
  fail: string;
  log: string[];
}

const CLAUDE_MODELS: SessionModel[] = [
  { name: "opus", label: "Fake Opus", id: "fake-opus-1", efforts: ["low", "high"] },
  { name: "haiku", label: "Fake Haiku", id: "fake-haiku-1", efforts: [] },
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
    hold: false,
    fail: "",
    log: [],
    ...changes,
  };
}

async function settle(world: ProviderWorld) {
  while (world.hold) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (world.fail) {
    throw new Error(world.fail);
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
      world.log.push("status");
      await settle(world);
      return structuredClone(world.statuses);
    },
    update: async (provider: ProviderId) => {
      world.log.push(`update ${provider}`);
      await settle(world);
      const status = world.statuses.find((entry) => entry.provider === provider)!;
      status.version = world.latest[provider] ?? status.version;
      return structuredClone(status);
    },
  };
}
