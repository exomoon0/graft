import { z } from "zod";

export const AccountDocumentSchema = z
  .object({
    tabId: z.number().int().nonnegative(),
    navigationEpoch: z.string().min(1).max(200),
    url: z.string().url().max(2048),
  })
  .strict();

export type AccountDocument = z.infer<typeof AccountDocumentSchema>;

export function isLoginDocument(url: string): boolean {
  try {
    const page = new URL(url);
    if (page.protocol !== "https:" && page.protocol !== "http:") return true;
    return /(?:^|\/)(?:login|log-in|signin|sign-in|oauth|authorize|challenge|onboarding|verify)(?:\/|$)/i.test(
      page.pathname,
    );
  } catch {
    return true;
  }
}

export function exactActiveAccount(
  observed: {
    signedIn: boolean | "unknown";
    account?: string | undefined;
    document?: AccountDocument | undefined;
  },
  expected: string,
): boolean {
  const wanted = expected.trim().toLowerCase();
  return Boolean(
    wanted &&
    observed.signedIn === true &&
    observed.document &&
    !isLoginDocument(observed.document.url) &&
    observed.account?.trim().toLowerCase() === wanted,
  );
}
