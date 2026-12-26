/** The default visitor slug: the slug is the handle, so it never starts with `visitor-`. */
import { describe, expect, it } from "vitest";
import { defaultVisitorSlug } from "../src/cli/commands/setupGrant.js";

describe("defaultVisitorSlug", () => {
  it("keeps a valid app slug as the handle", () => {
    expect(defaultVisitorSlug("my-project")).toBe("my-project");
  });

  it("pads a too-short name at the end, never with the visitor- prefix", () => {
    expect(defaultVisitorSlug("a")).toBe("a-agent");
    expect(defaultVisitorSlug("")).toBe("agent");
  });

  it("drops a legacy visitor- prefix, which the backend refuses", () => {
    expect(defaultVisitorSlug("visitor-ada")).toBe("ada");
  });

  it("pads a reserved word, which the backend refuses as a handle", () => {
    expect(defaultVisitorSlug("visitor")).toBe("my-agent");
    expect(defaultVisitorSlug("api")).toBe("api-agent");
    expect(defaultVisitorSlug("support")).toBe("support-agent");
  });
});
