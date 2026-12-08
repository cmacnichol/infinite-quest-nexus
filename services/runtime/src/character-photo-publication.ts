import type { PrivateNormalizedImageArtifact } from "./private-image-normalization.js";

export type CharacterPhotoTarget = Readonly<{ ownerUserId: string; campaignId: string; worldId?: undefined } | { ownerUserId: string; worldId: string; campaignId?: undefined }>;
export type CharacterPhotoPublication = Readonly<{
  /** Stores one checked picture. It returns only when the file is final, so a link never points at a missing file. */
  publish(target: CharacterPhotoTarget, name: string, artifact: PrivateNormalizedImageArtifact): Promise<string>;
  close(): Promise<void>;
}>;
