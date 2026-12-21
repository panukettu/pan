import { httpMcpClient } from "../../src/core/mcp-client.ts";
import type { HttpMcpRelay } from "../../src/types.ts";

export async function draw(server: HttpMcpRelay) {
  const client = httpMcpClient(server, {});
  try {
    const [tool] = await client.listTools();
    if (!tool) {
      return "no tools";
    }
    const result = await client.callTool(tool.name, {});
    return result.content[0]?.text ?? "no result";
  } finally {
    await client.close();
  }
}
