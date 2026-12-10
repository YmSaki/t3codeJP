import { PRIVACY_POLICY_URL } from "@t3tools/shared/productIdentity";
import { describe, expect, it } from "vite-plus/test";

import { isLegalDocumentUrl } from "./legal-document-url";

describe("isLegalDocumentUrl", () => {
  it.each([
    "https://example.com/legal",
    "javascript:alert(1)",
    "https://t3.codes/legal",
    "https://t3.codes/privacy-policy",
  ])("rejects a URL outside the legal-document allowlist: %s", (url) => {
    expect(isLegalDocumentUrl(url)).toBe(false);
  });

  it("accepts the T3CodeJP privacy policy", () => {
    expect(isLegalDocumentUrl(PRIVACY_POLICY_URL)).toBe(true);
    expect(isLegalDocumentUrl(`${PRIVACY_POLICY_URL}#english`)).toBe(true);
  });
});
