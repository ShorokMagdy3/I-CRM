import { describe, it, expect, vi } from "vitest";

vi.mock("../../../lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../../env.js", () => ({ default: {} }));
vi.mock("../../../utils/normalizePhone.js", () => ({ normalizePhoneNumber: (p: string) => p }));
vi.mock("../../../utils/s3.js", () => ({ metaUrlToS3: vi.fn(), uploadToS3: vi.fn() }));

import { detectChannelFromPlatforms } from "../facebook.attribution.js";

describe("detectChannelFromPlatforms", () => {
  it("instagram only -> INSTAGRAM", () => expect(detectChannelFromPlatforms(["instagram"])).toBe("INSTAGRAM"));
  it("facebook only -> FACEBOOK", () => expect(detectChannelFromPlatforms(["facebook"])).toBe("FACEBOOK"));
  it("ignores messenger/audience_network", () => expect(detectChannelFromPlatforms(["instagram", "messenger"])).toBe("INSTAGRAM"));
  it("both or none -> null", () => {
    expect(detectChannelFromPlatforms(["facebook", "instagram"])).toBeNull();
    expect(detectChannelFromPlatforms([])).toBeNull();
    expect(detectChannelFromPlatforms(undefined)).toBeNull();
  });
});