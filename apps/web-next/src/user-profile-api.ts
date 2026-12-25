import {
  userProfileSchema,
  userProfileUpdateSchema,
  type UserProfile,
  type UserProfileUpdate
} from "@infinite-quest/contracts";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

async function profileRequest(path: string, init?: RequestInit): Promise<UserProfile> {
  let response: Response;
  try {
    response = await fetch(path, {
      headers: { Accept: "application/json", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
      ...init
    });
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "Profile settings could not be reached.");
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // The status below supplies a safe recovery message.
  }
  if (!response.ok) {
    const value = record(body);
    throw new Error(typeof value?.message === "string" ? value.message : "Profile settings could not be saved. Try again.");
  }
  const value = record(body);
  return userProfileSchema.parse(value?.user);
}

export async function loadUserProfile(signal?: AbortSignal): Promise<UserProfile> {
  return profileRequest("/api/v1/session", signal ? {signal} : {});
}

export async function updateUserProfile(request: UserProfileUpdate, signal?: AbortSignal): Promise<UserProfile> {
  const payload = userProfileUpdateSchema.parse(request);
  return profileRequest("/api/v1/users/me/profile", {
    method: "PATCH",
    // A change that was made right before the page is left still arrives.
    keepalive: true,
    ...(signal ? {signal} : {}),
    body: JSON.stringify(payload)
  });
}
