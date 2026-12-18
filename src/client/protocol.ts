import { PermanentConnectError } from "../shared/errors.ts";
import { HOST_PROTOCOL } from "../shared/version.ts";
import type { PanApi } from "../types.ts";

export async function verifyHost(api: PanApi, alias?: string) {
  const name = alias ? `${alias}: remote pan` : "pan host";
  let info;
  try {
    info = await api.hostInfo();
  } catch {
    throw new Error(`${name}: could not read host information`);
  }
  if (info?.protocol !== HOST_PROTOCOL || !Array.isArray(info.capabilities)) {
    const advice = alias
      ? "update the remote core or local client"
      : "update core or client · pan kill stops the old host and its sessions";
    throw new PermanentConnectError(
      `${name}: incompatible protocol (need ${HOST_PROTOCOL}) · ${advice}`,
    );
  }
}
