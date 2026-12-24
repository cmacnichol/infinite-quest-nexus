import { bindPrivateBoundedStreamLimits } from "../../../packages/application/src/assets/private-secure-storage.js";
import type { SecureFilesystemAdapter } from "./secure-filesystem-adapter.js";

export type OriginalAssetRequest = Readonly<{ ownerUserId: string; assetId: string; maximumBytes: number }>;

/** The stored file of an asset, for work that needs all of it at once. */
export async function readOriginalAssetBytes(
  storage: Pick<SecureFilesystemAdapter, "openAssetSession">,
  input: OriginalAssetRequest,
): Promise<Buffer> {
  const session = await storage.openAssetSession({
    scope: { ownerUserId: input.ownerUserId, assetId: input.assetId },
    request: { kind: "original" },
    limits: bindPrivateBoundedStreamLimits({
      maximumBytes: input.maximumBytes,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  });
  if (!session) throw Object.assign(new Error("Asset not found."), { statusCode: 404 });
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    for await (const chunk of session.chunks) {
      byteLength += chunk.byteLength;
      if (byteLength > input.maximumBytes) throw new Error("archive_size_limit_exceeded");
      chunks.push(chunk);
    }
    await session.finalize("eof");
  } catch (error) {
    await session.finalize("read_failure").catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), byteLength);
}
