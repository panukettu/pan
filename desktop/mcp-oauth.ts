import type {
  McpOAuthConfig,
  McpOAuthRequest,
  McpOAuthStatus,
  McpServerStatus,
} from "../src/client/client.ts";
import { isMcpEnvRef } from "../src/shared/env.ts";
import { type DesktopApi, webLink } from "./bridge.ts";

export interface OAuthDraft {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string;
  redirectPort: string;
}

export const NO_OAUTH: OAuthDraft = {
  enabled: false,
  clientId: "",
  clientSecret: "",
  authorizationUrl: "",
  tokenUrl: "",
  scopes: "",
  redirectPort: "",
};

export function oauthDraft({ scopes, redirectPort, ...config }: McpOAuthConfig): OAuthDraft {
  return {
    ...NO_OAUTH,
    ...config,
    enabled: true,
    scopes: scopes.join("\n"),
    redirectPort: String(redirectPort ?? ""),
  };
}

export function parseOAuth(draft: OAuthDraft): McpOAuthConfig {
  const clientSecret = draft.clientSecret.trim();
  if (clientSecret && !isMcpEnvRef(clientSecret)) {
    throw new Error("client secret must name an environment variable, such as $MY_CLIENT_SECRET");
  }
  const redirectPort = draft.redirectPort.trim();
  if (!/^\d*$/u.test(redirectPort)) {
    throw new Error("redirect port must be a number");
  }
  return {
    clientId: draft.clientId.trim(),
    ...(clientSecret && { clientSecret }),
    authorizationUrl: draft.authorizationUrl.trim(),
    tokenUrl: draft.tokenUrl.trim(),
    scopes: draft.scopes.split(/\s+/u).filter(Boolean),
    ...(redirectPort && { redirectPort: Number(redirectPort) }),
  };
}

type Action = McpOAuthRequest["action"];

interface SignIn {
  text: string;
  tone: string;
  actions: { action: Action; label: string }[];
}

export const SIGN_IN: Record<McpOAuthStatus["state"], SignIn> = {
  disconnected: {
    text: "signed out",
    tone: "missing",
    actions: [{ action: "login", label: "sign in" }],
  },
  pending: {
    text: "finish in browser",
    tone: "missing",
    actions: [
      { action: "login", label: "reopen" },
      { action: "logout", label: "cancel" },
    ],
  },
  connected: {
    text: "connected",
    tone: "ready",
    actions: [{ action: "logout", label: "sign out" }],
  },
  error: {
    text: "sign-in failed",
    tone: "failed",
    actions: [
      { action: "login", label: "sign in" },
      { action: "logout", label: "sign out" },
    ],
  },
};

export function serverState({ missingEnv, oauth }: McpServerStatus) {
  if (missingEnv.length > 0) {
    return { text: `missing ${missingEnv.join(", ")}`, tone: "missing" };
  }
  return oauth ? SIGN_IN[oauth.state] : { text: "ready", tone: "ready" };
}

type Api = Pick<DesktopApi, "mcpOAuth" | "openLink">;

/** A sign-in nobody can finish is cancelled. */
export async function requestSignIn(api: Api, request: McpOAuthRequest) {
  const { url } = await api.mcpOAuth(request);
  if (request.action === "logout") {
    return;
  }
  try {
    if (!url || !webLink(url)) {
      throw new Error("the host returned no web link to sign in with");
    }
    await api.openLink(url);
  } catch (error) {
    await api.mcpOAuth({ server: request.server, action: "logout" });
    throw error;
  }
}
