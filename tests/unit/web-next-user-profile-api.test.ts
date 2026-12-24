import { afterEach, describe, expect, it, vi } from "vitest";
import { loadUserProfile, updateUserProfile } from "../../apps/web-next/src/user-profile-api.js";

const profile = {
  id: "11111111-1111-4111-8111-111111111111",
  systemKey: "initial-owner",
  displayName: "Initial Owner",
  settings: { autoSubmitTurnChoices: true, continuousReading: false, defaultTurnControlStyle: "flexible_action" }
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("web-next user profile API", () => {
  it("reads the profile from the session and saves changes to the user's own profile", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => reply({ user: profile }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;

    expect(await loadUserProfile(signal)).toMatchObject({ displayName: "Initial Owner", settings: { autoSubmitTurnChoices: true } });
    expect(fetch).toHaveBeenLastCalledWith("/api/v1/session", expect.objectContaining({ signal }));

    await updateUserProfile({ displayName: "Atlas Keeper", settings: { continuousReading: true } }, signal);
    const [url, init] = fetch.mock.lastCall!;
    expect(url).toBe("/api/v1/users/me/profile");
    expect(init).toMatchObject({ method: "PATCH", signal, headers: { "Content-Type": "application/json" } });
    expect(JSON.parse(String(init?.body))).toMatchObject({ displayName: "Atlas Keeper", settings: { continuousReading: true } });
  });

  it("sends nothing for an invalid name", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(updateUserProfile({ displayName: "" } as never)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports the server's message, a general one without it, and a failed connection", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ message: "Profile changed elsewhere." }, 409))
      .mockResolvedValueOnce(new Response("<html>", { status: 502 }))
      .mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", fetch);
    await expect(loadUserProfile()).rejects.toThrow("Profile changed elsewhere.");
    await expect(updateUserProfile({ displayName: "Atlas Keeper" })).rejects.toThrow("Profile settings could not be saved. Try again.");
    await expect(loadUserProfile()).rejects.toThrow("offline");
  });
});
