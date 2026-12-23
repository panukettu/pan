import type { McpOAuthRequest, McpServerStatus } from "../src/client/client.ts";
import { TextField } from "./mcp-fields.tsx";
import { type OAuthDraft, SIGN_IN } from "./mcp-oauth.ts";

interface FieldsProps {
  draft: OAuthDraft;
  busy: boolean;
  onChange: (next: OAuthDraft) => void;
}

const FIELDS = [
  { key: "clientId", label: "client id", placeholder: "from the provider's console" },
  {
    key: "clientSecret",
    label: "client secret variable (optional)",
    placeholder: "$MY_CLIENT_SECRET",
  },
  {
    key: "authorizationUrl",
    label: "authorization url",
    placeholder: "https://accounts.example.com/authorize",
  },
  { key: "tokenUrl", label: "token url", placeholder: "https://accounts.example.com/token" },
  {
    key: "scopes",
    label: "scopes (separated by spaces or lines)",
    placeholder: "example.read",
    rows: 2,
  },
  { key: "redirectPort", label: "redirect port (optional)", placeholder: "any free port" },
] as const;

function RedirectNote({ port }: { port: string }) {
  return (
    <p className="mcp-note">
      redirect to allow at the provider:{" "}
      <code>{`http://127.0.0.1${port && `:${port}`}/callback`}</code>
      {!port && " on any port"}
    </p>
  );
}

export function OAuthFields({ draft, busy, onChange }: FieldsProps) {
  return (
    <>
      <label className="mcp-check">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={busy}
          onChange={(event) => onChange({ ...draft, enabled: event.target.checked })}
        />
        OAuth sign-in (hosted servers such as Gmail)
      </label>
      {draft.enabled && <RedirectNote port={draft.redirectPort.trim()} />}
      {draft.enabled &&
        FIELDS.map(({ key, ...field }) => (
          <TextField
            key={key}
            {...field}
            value={draft[key]}
            disabled={busy}
            onChange={(value) => onChange({ ...draft, [key]: value })}
          />
        ))}
    </>
  );
}

interface ButtonsProps {
  server: McpServerStatus;
  onSignIn: (request: McpOAuthRequest) => void;
}

export function SignInButtons({ server: { name, oauth }, onSignIn }: ButtonsProps) {
  const actions = oauth ? SIGN_IN[oauth.state].actions : [];
  return actions.map(({ action, label }) => (
    <button
      key={action}
      type="button"
      aria-label={`${label} ${name}`}
      onClick={() => onSignIn({ server: name, action })}
    >
      {label}
    </button>
  ));
}
