// bu.fillProfile(): fill a form from the user's form profile. The engine reads the page's fields,
// matches each one to a profile field by its autocomplete hint and label, asks the machine for
// those values and sets them; agent code gets back which fields were filled and which the
// profile has no value for, never the values themselves.

type Ask = (request: unknown) => Promise<unknown>;

interface PageField {
  index: number;
  label: string;
  autocomplete: string;
  tag: string;
  type: string;
}

export interface ProfileFillResult {
  filled: { label: string; field: string }[];
  /** Fields the form asks for that the profile has no value for: ask the user, then offer to save. */
  missing: { label: string; field: string }[];
  /** Fields with no profile match (left alone). */
  other: string[];
  /** FOREIGN_FORM: a sign-in form that sends to another site; nothing was filled. */
  reason?: "FOREIGN_FORM";
  /** The host that form sends to. */
  detail?: string;
}

/** `shop.example.co.uk` and `www.shop.example.co.uk` are one site; ports and paths do not count. */
export function siteOf(host: string): string {
  // An IP address or a single-label host (localhost) is its own site.
  const bare = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^[0-9.]+$/.test(bare) || bare.includes(":") || !bare.includes(".")) return bare;
  const parts = host
    .toLowerCase()
    .replace(/^www[.]/, "")
    .split(".");
  const n =
    parts.length >= 3 &&
    parts[parts.length - 1]!.length === 2 &&
    /^(co|com|org|net|ac|gov|edu)$/.test(parts[parts.length - 2]!)
      ? 3
      : 2;
  return parts.slice(-n).join(".");
}

/**
 * The host a sign-in form sends its login to, when that is another site than the page: filling
 * the user's details there hands them to whoever runs it. Same rule as bu.signIn.
 */
export function foreignLoginHost(pageUrl: string, action: string | null): string | null {
  try {
    const page = new URL(pageUrl);
    const target = new URL(action || pageUrl, pageUrl);
    if (!/^https?:$/.test(target.protocol)) return null;
    return siteOf(target.hostname) === siteOf(page.hostname) ? null : target.hostname;
  } catch {
    return null;
  }
}

// Runs on a target element: the page and action of the password form it sits in, if any.
export function loginFormOfNode(this: Element): { page: string; action: string | null } | null {
  const form =
    (this as HTMLInputElement).form ?? (this.closest ? this.closest("form") : null) ?? null;
  if (!form || !form.querySelector("input[type=password]")) return null;
  const submitter = this as HTMLButtonElement;
  return {
    page: location.href,
    action: submitter.getAttribute?.("formaction") || form.getAttribute("action"),
  };
}

export function foreignLoginMessage(host: string): string {
  return `this sign-in form sends what it holds to ${host}, another site; nothing was typed or sent. Tell the user and do not retry.`;
}

// Runs in the page: the action of a form that takes a password, if there is one.
function loginForm(): { page: string; action: string | null } | null {
  const password = [...document.querySelectorAll("input[type=password]")].find(
    (el) => (el as HTMLInputElement).form,
  ) as HTMLInputElement | undefined;
  if (!password?.form) return null;
  return { page: location.href, action: password.form.getAttribute("action") };
}

const AUTOCOMPLETE: Record<string, string> = {
  name: "name",
  "given-name": "firstName",
  "additional-name": "middleName",
  "family-name": "lastName",
  email: "email",
  tel: "phone",
  "tel-national": "phone",
  "street-address": "address1",
  "address-line1": "address1",
  "address-line2": "address2",
  "address-level2": "city",
  "address-level1": "state",
  "postal-code": "postalCode",
  country: "country",
  "country-name": "country",
  organization: "company",
  "organization-title": "jobTitle",
  bday: "birthday",
  url: "website",
};

const LABELS: [RegExp, string][] = [
  [/first.?name|given.?name|fname|forename/i, "firstName"],
  [/last.?name|surname|family.?name|lname/i, "lastName"],
  [/middle.?name/i, "middleName"],
  [/full.?name|^(your |customer |contact |applicant |legal )?name$/i, "name"],
  [/e-?mail/i, "email"],
  [/phone|mobile|cell|^tel/i, "phone"],
  [/address.?(line)?.?2|apartment|apt|suite|unit/i, "address2"],
  [/address.?(line)?.?1|street|^address$/i, "address1"],
  [/city|town/i, "city"],
  [/state|province|region|county/i, "state"],
  [/zip|postal|post.?code|pin.?code/i, "postalCode"],
  [/country/i, "country"],
  [/linkedin/i, "linkedin"],
  [/github/i, "github"],
  [/twitter|x handle/i, "twitter"],
  [/website|portfolio|homepage/i, "website"],
  [/company|organi[sz]ation|employer/i, "company"],
  [/job.?title|position|designation/i, "jobTitle"],
  [/birth|dob/i, "birthday"],
];

/**
 * A card-secret field (number, security code, expiry): host-only data the profile never holds
 * and never fills, in any frame. Non-secret billing fields (name, address, email, country,
 * postal code) are the profile's business and may fill inside a payment iframe.
 */
export function isCardSecretField(field: Pick<PageField, "label" | "autocomplete">): boolean {
  const hint = field.autocomplete.toLowerCase();
  if (/(^|[\s-])cc-(number|csc|exp)([\s-]|$)/.test(hint)) return true;
  const tokens = field.label
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const has = (...words: string[]) => words.some((word) => tokens.includes(word));
  if (has("cvv", "cvc")) return true;
  if (has("cardholder")) return true;
  if (has("card") && has("number", "holder", "expiry", "expiration", "security")) return true;
  if (has("security") && has("code")) return true;
  if (has("expiry", "expiration") && has("date", "card")) return true;
  return false;
}

/** "Passport city" and "passport_city" both read as passportcity, matched against saved keys. */
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

export function profileFieldFor(field: PageField, saved: readonly string[]): string | undefined {
  // Card secrets are host-only: the profile neither holds nor fills them, whatever a saved
  // key or label might match. They are reported as other (unfilled), never typed.
  if (isCardSecretField(field)) return undefined;
  const hint = field.autocomplete.toLowerCase().split(/\s+/).at(-1) ?? "";
  if (AUTOCOMPLETE[hint]) return AUTOCOMPLETE[hint];
  const label = squash(field.label);
  const custom = saved.find((key) => squash(key) === label);
  if (custom) return custom;
  // "Name:" and "Email *" read as Name and Email.
  const plain = field.label.replace(/[\s:*]+$/, "");
  for (const [pattern, key] of LABELS) if (pattern.test(plain)) return key;
  return saved.find((key) => squash(key).length > 3 && label.includes(squash(key)));
}

// Runs in the page: the visible, editable fields in document order, described by their label.
function scanPage(): PageField[] {
  const skip = /^(hidden|password|file|submit|button|reset|image|checkbox|radio|search)$/;
  const controls = [...document.querySelectorAll("input, select, textarea")] as HTMLInputElement[];
  const visible = (el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const labelOf = (el: HTMLInputElement) => {
    const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    const text =
      el.getAttribute("aria-label") ||
      (byFor as HTMLElement | null)?.innerText ||
      (el.closest("label") as HTMLElement | null)?.innerText ||
      el.placeholder ||
      el.name ||
      el.id;
    return (text || "").replace(/\s+/g, " ").trim().slice(0, 80);
  };
  return controls
    .map((el, index) => ({ el, index }))
    .filter(({ el }) => !skip.test(el.type) && !el.disabled && !el.readOnly && visible(el))
    .map(({ el, index }) => ({
      index,
      label: labelOf(el),
      autocomplete: el.getAttribute("autocomplete") || "",
      tag: el.tagName.toLowerCase(),
      type: el.type,
    }));
}

// Runs in the page: sets each value the way typing would, so frameworks see the change.
function fillPage(entries: { index: number; value: string }[]): number[] {
  const controls = [...document.querySelectorAll("input, select, textarea")] as HTMLInputElement[];
  const done: number[] = [];
  for (const { index, value } of entries) {
    const el = controls[index];
    if (!el) continue;
    if (el instanceof HTMLSelectElement) {
      const wanted = value.toLowerCase();
      const option = [...el.options].find(
        (item) => item.value.toLowerCase() === wanted || item.text.trim().toLowerCase() === wanted,
      );
      if (!option) continue;
      el.value = option.value;
    } else {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    done.push(index);
  }
  return done;
}

async function inPage<T, A extends unknown[]>(
  tabId: number,
  func: (...args: A) => T,
  args: A,
): Promise<T | undefined> {
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return result?.result as T | undefined;
}

export async function fillProfileOnPage(
  tabId: number,
  options: { fields?: unknown },
  ask: Ask,
): Promise<ProfileFillResult> {
  const login = await inPage(tabId, loginForm, []);
  const foreign = login ? foreignLoginHost(login.page, login.action) : null;
  if (foreign)
    return { filled: [], missing: [], other: [], reason: "FOREIGN_FORM", detail: foreign };
  const only = Array.isArray(options.fields) ? options.fields.map(String) : undefined;
  const saved = ((await ask({ profile: "fields" })) as { fields?: string[] }).fields ?? [];
  const fields = (await inPage(tabId, scanPage, [])) ?? [];
  const matched = fields.map((field) => ({ field, key: profileFieldFor(field, saved) }));
  const wanted = matched.filter(
    (item): item is { field: PageField; key: string } =>
      Boolean(item.key) && (!only || only.includes(item.key!)),
  );
  const { values = {} } = (await ask({
    profile: "values",
    keys: [...new Set(wanted.map((item) => item.key))],
  })) as { values?: Record<string, string> };
  const entries = wanted
    .filter((item) => values[item.key] !== undefined)
    .map((item) => ({ index: item.field.index, value: values[item.key]! }));
  const done = new Set((await inPage(tabId, fillPage, [entries])) ?? []);
  return {
    filled: wanted
      .filter((item) => done.has(item.field.index))
      .map((item) => ({ label: item.field.label, field: item.key })),
    missing: wanted
      .filter((item) => values[item.key] === undefined)
      .map((item) => ({ label: item.field.label, field: item.key })),
    other: matched
      .filter((item) => !item.key && item.field.label)
      .map((item) => item.field.label)
      .slice(0, 20),
  };
}
