import { constants } from "node:fs";
import {
  cp,
  link,
  stat,
  unlink,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import nodePath from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AhpErrorCodes,
  JsonRpcErrorCodes,
  type AhpRequest,
  type ResourceWriteParams,
  type ResourceReadParams,
  type ResourceResolveParams,
  type ResourceCopyParams,
  type ResourceDeleteParams,
  type ResourceListResult,
} from "@microsoft/agent-host-protocol";
import { RpcError } from "@microsoft/agent-host-protocol/client";

import { ContentEncoding, ResourceType, ResourceWriteMode } from "./enums.ts";

export function filePath(uri: string) {
  try {
    if (typeof uri === "string" && uri.startsWith("file://")) {
      return fileURLToPath(uri);
    }
  } catch {
    // Invalid file URL.
  }
  throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Expected a file URI");
}

const errors = new Map([
  ["ENOENT", AhpErrorCodes.NotFound],
  ["ENOTDIR", AhpErrorCodes.NotFound],
  ["EACCES", AhpErrorCodes.PermissionDenied],
  ["EPERM", AhpErrorCodes.PermissionDenied],
  ["EROFS", AhpErrorCodes.PermissionDenied],
  ["EEXIST", AhpErrorCodes.AlreadyExists],
  ["ERR_FS_CP_EEXIST", AhpErrorCodes.AlreadyExists],
  ["ENOTEMPTY", AhpErrorCodes.AlreadyExists],
  ["EINVAL", JsonRpcErrorCodes.InvalidParams],
  ["EISDIR", JsonRpcErrorCodes.InvalidParams],
  ["ERR_INVALID_ARG_VALUE", JsonRpcErrorCodes.InvalidParams],
]);

async function resolve({ uri, followSymlinks = true }: ResourceResolveParams) {
  const path = filePath(uri);
  const target = followSymlinks ? await realpath(path) : path;
  const info = await lstat(target);
  const type = info.isDirectory() ? ResourceType.Directory : ResourceType.File;
  return {
    uri: followSymlinks ? pathToFileURL(target).href : uri,
    type: info.isSymbolicLink() ? ResourceType.Symlink : type,
    size: info.size,
    mtime: info.mtime.toISOString(),
    ctime: info.birthtime.toISOString(),
  };
}

async function directoryLink(path: string) {
  try {
    const target = await stat(path);
    return target.isDirectory();
  } catch {
    return false;
  }
}

async function list(uri: string): Promise<ResourceListResult> {
  const path = filePath(uri);
  const entries = await readdir(path, { withFileTypes: true });
  return {
    entries: await Promise.all(
      entries.map(async (e) => {
        const directory =
          e.isDirectory() ||
          (e.isSymbolicLink() && (await directoryLink(nodePath.join(path, e.name))));
        return { name: e.name, type: directory ? ("directory" as const) : ("file" as const) };
      }),
    ),
  };
}

function codec(encoding: ResourceWriteParams["encoding"]) {
  if (encoding !== ContentEncoding.Base64 && encoding !== ContentEncoding.Utf8) {
    throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Invalid encoding");
  }
  return encoding === ContentEncoding.Base64 ? "base64" : "utf8";
}

async function read({ uri, encoding = ContentEncoding.Base64 }: ResourceReadParams) {
  const data = await readFile(filePath(uri), codec(encoding));
  return { data, encoding };
}

function validate({
  mode = ResourceWriteMode.Truncate,
  position = 0,
  data,
  ifMatch,
}: ResourceWriteParams) {
  if (ifMatch !== undefined) {
    throw new RpcError(AhpErrorCodes.Conflict, "No matching resource version");
  }
  if (
    typeof data !== "string" ||
    !Number.isSafeInteger(position) ||
    position < 0 ||
    ![ResourceWriteMode.Insert, ResourceWriteMode.Append, ResourceWriteMode.Truncate].includes(mode)
  ) {
    throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Invalid write parameters");
  }
}

async function write(params: ResourceWriteParams) {
  validate(params);
  const { uri, encoding, data, mode, position = 0, createOnly } = params;
  const bytes = Buffer.from(data, codec(encoding));
  const path = filePath(uri);
  if (position === 0) {
    const flag = mode === ResourceWriteMode.Append ? "a" : "w";
    if (createOnly || mode !== ResourceWriteMode.Insert) {
      return writeFile(path, bytes, { flag: createOnly ? "wx" : flag });
    }
  }
  return splice(path, bytes, params);
}

async function existingBytes(path: string, position: number) {
  try {
    return await readFile(path);
  } catch (error) {
    if (position === 0 && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return Buffer.alloc(0);
    }
    throw error;
  }
}

async function splice(
  path: string,
  bytes: Buffer,
  { mode, position = 0, createOnly }: ResourceWriteParams,
) {
  const before = await existingBytes(path, position);
  if (createOnly) {
    throw new RpcError(AhpErrorCodes.AlreadyExists, "File exists");
  }
  if (position > before.length) {
    throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Offset outside file");
  }
  const offset = mode === ResourceWriteMode.Append ? before.length - position : position;
  const parts = [before.subarray(0, offset), bytes];
  if (mode === ResourceWriteMode.Insert || mode === ResourceWriteMode.Append) {
    parts.push(before.subarray(offset));
  }
  await writeFile(path, Buffer.concat(parts));
}

async function remove({ uri, recursive = false }: ResourceDeleteParams) {
  const path = filePath(uri);
  const info = await lstat(path);
  return info.isDirectory() && !recursive ? rmdir(path) : rm(path, { recursive });
}

async function ensureMissing(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new RpcError(AhpErrorCodes.AlreadyExists, "Destination exists");
}

async function moveExclusive(source: string, dest: string) {
  try {
    await link(source, dest);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EXDEV")) {
      throw error;
    }
    await copyFile(source, dest, constants.COPYFILE_EXCL);
  }
  await unlink(source);
}

async function transfer(params: ResourceCopyParams, move: boolean) {
  const source = filePath(params.source);
  const dest = filePath(params.destination);
  if (params.failIfExists) {
    const info = await lstat(source);
    if (move && info.isFile()) {
      return moveExclusive(source, dest);
    }
    await ensureMissing(dest);
  }
  if (move) {
    return rename(source, dest);
  }
  return cp(source, dest, {
    recursive: true,
    force: !params.failIfExists,
    errorOnExist: Boolean(params.failIfExists),
  });
}

async function mutate(request: AhpRequest) {
  switch (request.method) {
    case "resourceWrite": {
      return write(request.params);
    }
    case "resourceMkdir": {
      return mkdir(filePath(request.params.uri), { recursive: true });
    }
    case "resourceDelete": {
      return remove(request.params);
    }
    case "resourceMove":
    case "resourceCopy": {
      return transfer(request.params, request.method === "resourceMove");
    }
    default: {
      throw new RpcError(JsonRpcErrorCodes.MethodNotFound, "Unknown method");
    }
  }
}

export async function resource(request: AhpRequest) {
  try {
    switch (request.method) {
      case "resourceList": {
        return await list(request.params.uri);
      }
      case "resourceResolve": {
        return await resolve(request.params);
      }
      case "resourceRead": {
        return await read(request.params);
      }
      default: {
        await mutate(request);
        return {};
      }
    }
  } catch (error) {
    throw fileError(error);
  }
}

function fileError(error: unknown) {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return new RpcError(errors.get(error.code) ?? JsonRpcErrorCodes.InternalError, error.message);
  }
  return error;
}
