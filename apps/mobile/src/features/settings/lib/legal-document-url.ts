import { PRIVACY_POLICY_URL } from "@t3tools/shared/productIdentity";

export const LEGAL_URL = PRIVACY_POLICY_URL;

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const LEGAL_DOCUMENT_IDENTITY = webDocumentIdentity(LEGAL_URL);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && identity === LEGAL_DOCUMENT_IDENTITY;
}
