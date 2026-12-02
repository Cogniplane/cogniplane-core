import { afterEach, describe, expect, it } from "vitest";
import { IntegrationRegistry } from "../../../../apps/backend/src/test-helpers/overlay-testing.js";
import { registerMicrosoftDescriptor } from "./register-microsoft-descriptor.js";

describe("registerMicrosoftDescriptor", () => {
  const originalEnv = process.env.MICROSOFT_OAUTH_REDIRECT_URI;

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.MICROSOFT_OAUTH_REDIRECT_URI = originalEnv;
    } else {
      delete process.env.MICROSOFT_OAUTH_REDIRECT_URI;
    }
  });

  it("registers descriptor with unconfigured status when redirect URI is unset", () => {
    delete process.env.MICROSOFT_OAUTH_REDIRECT_URI;
    const registry = new IntegrationRegistry();
    registerMicrosoftDescriptor(registry);

    const descriptor = registry.get("microsoft");
    expect(descriptor).not.toBeNull();
    expect(descriptor?.id).toBe("microsoft");
    expect(descriptor?.platformStatus).toBeDefined();

    const status = descriptor?.platformStatus?.({} as never);
    expect(status).toEqual({
      configured: false,
      message: "MICROSOFT_OAUTH_REDIRECT_URI is not configured."
    });
  });

  it("registers descriptor with configured status when redirect URI is set", () => {
    process.env.MICROSOFT_OAUTH_REDIRECT_URI = "https://app.example.com/callback";
    const registry = new IntegrationRegistry();
    registerMicrosoftDescriptor(registry);

    const descriptor = registry.get("microsoft");
    expect(descriptor).not.toBeNull();

    const status = descriptor?.platformStatus?.({} as never);
    expect(status).toEqual({
      configured: true,
      message: null
    });
  });
});
