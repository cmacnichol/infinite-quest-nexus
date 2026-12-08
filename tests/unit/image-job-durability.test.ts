import { describe, expect, it } from "vitest";
import { ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import { imageProviderFailureMetadata } from "../../services/runtime/src/illustration-image-job-adapter.js";

describe("durable asynchronous image jobs", () => {
  it("classifies provider destination denials as permanent image-job failures", () => {
    expect(imageProviderFailureMetadata(new ProviderDestinationNotAllowedError("address")))
      .toMatchObject({
        code: "PROVIDER_DESTINATION_NOT_ALLOWED",
        permanent: true,
        expired: false,
        remoteTerminal: false
      });
  });
});
