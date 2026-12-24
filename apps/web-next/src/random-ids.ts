import { uuidFromSecureRandomBytes } from "@infinite-quest/client-web";

/**
 * Browsers leave `crypto.randomUUID` out when the page comes over plain http, as in many home networks.
 * Creating a world, saving characters and other actions need it there as well.
 */
export function provideRandomIds(crypto: Crypto = globalThis.crypto): void {
  if (typeof crypto.randomUUID === "function") return;
  Object.defineProperty(crypto, "randomUUID", { configurable: true, writable: true, value: () => uuidFromSecureRandomBytes(crypto.getRandomValues(new Uint8Array(16))) });
}
