import { describe, expect, it } from "vitest";
import { computeDandanplaySignature } from "../src/dandanplay.ts";

describe("DanDanPlay v2 X-Signature golden vectors", () => {
  it("matches official match_endpoint vector", async () => {
    const sig = await computeDandanplaySignature(
      "uvuapp",
      1700000000,
      "/api/v2/match",
      "secret123",
    );
    expect(sig).toBe("CvGX9kE7/S0FBQ8ai5r0SLgrQNXBt0TF1uqWcryGbns=");
  });

  it("matches comment_endpoint_excludes_query vector", async () => {
    const sig = await computeDandanplaySignature(
      "my_app_id",
      1723456789,
      "/api/v2/comment/175290003",
      "top_secret_key!",
    );
    expect(sig).toBe("8UERP7htT9xk+w6KNJ/emREbnX/twCRvDBPBsj3R/VE=");
  });

  it("matches empty_credentials_root_path vector", async () => {
    const sig = await computeDandanplaySignature("", 0, "/", "");
    expect(sig).toBe("H/cOyHmss3eQAmoBlBniFR3Hgh0qYvUf2BD9ACDofUI=");
  });
});
