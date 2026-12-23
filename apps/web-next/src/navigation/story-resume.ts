export interface ResumeCandidate {
  readonly id: string;
  readonly status: string;
}

export interface StoryResumeStore {
  read(): string | null;
  remember(campaignId: string): void;
  forget(): void;
}

export const STORY_RESUME_STORAGE_KEY = "infinite-quest.story-resume.v1";

const MAX_CAMPAIGN_ID_LENGTH = 512;

export function isAppEntryPath(pathname: string): boolean {
  return pathname === "/app" || pathname === "/app/";
}

function isCampaignId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_CAMPAIGN_ID_LENGTH
    && !/[\\/\\?#\u0000-\u001f\u007f]/u.test(value);
}

function parseMarker(value: string | null): string | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const marker = parsed as Record<string, unknown>;
    return marker.version === 1 && isCampaignId(marker.campaignId) ? marker.campaignId : null;
  } catch {
    return null;
  }
}

export function createStoryResumeStore(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null
): StoryResumeStore {
  return {
    read() {
      try {
        return parseMarker(storage?.getItem(STORY_RESUME_STORAGE_KEY) ?? null);
      } catch {
        return null;
      }
    },
    remember(campaignId) {
      if (!isCampaignId(campaignId)) return;
      try {
        storage?.setItem(STORY_RESUME_STORAGE_KEY, JSON.stringify({ version: 1, campaignId }));
      } catch {
        // Resume navigation remains optional when browser storage is unavailable.
      }
    },
    forget() {
      try {
        storage?.removeItem(STORY_RESUME_STORAGE_KEY);
      } catch {
        // A stale marker is harmless because it only counts for a campaign that the server lists.
      }
    }
  };
}

/** The story to go on with: the one that was read last on this device while it is still active, else the first of `active`. */
export function nextStory<T extends ResumeCandidate>(lastRead: string | null, active: readonly T[]): T | null {
  return active.find((campaign) => campaign.id === lastRead && campaign.status === "active") ?? active.find((campaign) => campaign.status === "active") ?? null;
}
