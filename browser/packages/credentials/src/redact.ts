export function scrubVaultText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("[removed]");
  out = out.replace(
    /\b(password|passwd|pwd|secret|token)\b\s*[:=]\s*\S+/gi,
    (_match, key: string) => `${key}=[removed]`,
  );
  out = out.replace(/[A-Za-z0-9+/_=-]{40,}/g, "[removed]");
  return out;
}
