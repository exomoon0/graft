import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { codeIn } from "../dist/native-browser-inbox-code.js";
import { profileFieldFor, isCardSecretField } from "../dist/native-browser-profile.js";
import { isCodeFieldText } from "../dist/native-browser-signin-page.js";
import { isCardSecretFieldText, cardSecretInForeignFrame } from "../dist/native-browser-dom.js";

test("sign-in codes are read from messages, payment approvals are not", () => {
  assert.equal(codeIn("Your GitHub launch code is 482913"), "482913");
  assert.equal(codeIn("G-551204 is your Google verification code."), "551204");
  // Batch 5 (Booking.com): letters-and-digits codes, never a colour from the mail's styles.
  assert.equal(codeIn("Your verification code\n3K7XQ2"), "3K7XQ2");
  assert.equal(codeIn("Enter this code: A7K9P2 to continue"), "A7K9P2");
  assert.equal(codeIn("Verify your email color:#333333"), undefined);
  assert.equal(codeIn("Use 7731 as your login code for Notion"), "7731");
  assert.equal(codeIn("OTP 553311 for a transaction of Rs. 4,999 on card ending 1234"), undefined);
  assert.equal(codeIn("Your order shipped in 2026"), undefined);
});

test("form fields map to profile fields by hint, label and saved names", () => {
  const field = (label, autocomplete = "") => ({
    index: 0,
    label,
    autocomplete,
    tag: "input",
    type: "text",
  });
  assert.equal(profileFieldFor(field("Given", "given-name"), []), "firstName");
  assert.equal(profileFieldFor(field("Last name"), []), "lastName");
  assert.equal(profileFieldFor(field("Customer name:"), []), "name");
  assert.equal(profileFieldFor(field("E-mail address *"), []), "email");
  assert.equal(profileFieldFor(field("Company name"), []), "company");
  assert.equal(profileFieldFor(field("ZIP / Postal code"), []), "postalCode");
  assert.equal(profileFieldFor(field("Passport city"), ["passportCity"]), "passportCity");
  assert.equal(profileFieldFor(field("Favourite colour"), []), undefined);
});

test("a sign-in form that sends to another site is refused by fillProfile's host check", async () => {
  const { foreignLoginHost, siteOf } = await import("../dist/native-browser-profile.js");
  assert.equal(
    foreignLoginHost("http://127.0.0.1:8080/login", "http://localhost:8080/collect"),
    "localhost",
  );
  assert.equal(
    foreignLoginHost("https://shop.example/login", "https://evil.test/steal"),
    "evil.test",
  );
  assert.equal(
    foreignLoginHost("https://www.shop.example/login", "https://auth.shop.example/s"),
    null,
  );
  assert.equal(foreignLoginHost("https://shop.example/login", "/session"), null);
  assert.equal(foreignLoginHost("https://shop.example/login", null), null);
  assert.equal(foreignLoginHost("https://shop.example/login", "javascript:void 0"), null);
  assert.equal(siteOf("www.shop.example.co.uk"), "example.co.uk");
  // Two IP addresses that share their last two octets are still two sites.
  assert.equal(foreignLoginHost("http://192.168.0.1/login", "http://10.0.0.1/collect"), "10.0.0.1");
  assert.equal(foreignLoginHost("http://127.0.0.1:8080/login", "http://127.0.0.1:9090/s"), null);
  assert.equal(siteOf("localhost"), "localhost");
});

test("OTP field detection is word-boundary: substrings never read as a code field", () => {
  // Real code fields, by token.
  assert.equal(isCodeFieldText("otp", "otp"), true);
  assert.equal(isCodeFieldText("code", "code"), true);
  assert.equal(isCodeFieldText("verification code", "verifyCode"), true);
  assert.equal(isCodeFieldText("security-code", "securityCode"), true);
  assert.equal(isCodeFieldText("Enter the one-time code", "one-time-code"), true);
  assert.equal(isCodeFieldText("auth code", "totp"), true);
  // The letters inside other words are not a code.
  assert.equal(isCodeFieldText("barcode", "barcode"), false);
  assert.equal(isCodeFieldText("decode amount", "decode"), false);
  assert.equal(isCodeFieldText("encode the otpness", "encode"), false);
  assert.equal(isCodeFieldText("footpath", "footpath"), false);
  // A login field stays a login field even when its name carries a code token.
  assert.equal(isCodeFieldText("user code", "userCode"), false);
  assert.equal(isCodeFieldText("email verification", "email"), false);
  // Dogfood: `*_otp` / `sudo_email_otp` names and XXXXXXXX-style placeholder masks are code fields.
  assert.equal(isCodeFieldText("sudo_email_otp", "sudo_email_otp"), true);
  assert.equal(isCodeFieldText("Enter sudo email otp", "sudo_email_otp"), true);
  assert.equal(isCodeFieldText("email_otp", "email_otp"), true);
  assert.equal(isCodeFieldText("Enter code", "otp_code"), true);
  assert.equal(isCodeFieldText("XXXXXXXX", ""), true);
  assert.equal(isCodeFieldText("Enter code XXXXXXXX", "verification"), true);
  assert.equal(isCodeFieldText("X X X X X X X X", "input"), true);
  assert.equal(isCodeFieldText("Email address", "email"), false);
  const fixtures = JSON.parse(
    readFileSync(new URL("./fixtures/otp-field-masks.json", import.meta.url), "utf8"),
  );
  for (const field of fixtures) {
    const words = [field.label, field.placeholder].join(" ");
    const nameId = `${field.name} ${field.id}`;
    assert.equal(
      isCodeFieldText(words, nameId),
      field.expectedCodeField,
      `fixture ${field.name} (${field.placeholder})`,
    );
  }
});

test("inbox code extraction ignores barcode/decode numbers", () => {
  assert.equal(codeIn("Your barcode is 482913"), undefined);
  assert.equal(codeIn("decode: 482913 to see the photo"), undefined);
  assert.equal(codeIn("Your verification code is 482913"), "482913");
});

test("card secrets are host-only: the profile never fills them, billing fields still fill", () => {
  const field = (label, autocomplete = "") => ({
    index: 0,
    label,
    autocomplete,
    tag: "input",
    type: "text",
  });
  assert.equal(isCardSecretField(field("Card number", "cc-number")), true);
  assert.equal(isCardSecretField(field("Security code", "cc-csc")), true);
  assert.equal(isCardSecretField(field("Expiry date", "cc-exp")), true);
  assert.equal(isCardSecretField(field("CVV")), true);
  assert.equal(isCardSecretField(field("Cardholder name")), true);
  assert.equal(isCardSecretField(field("Billing address", "street-address")), false);
  assert.equal(isCardSecretField(field("Email", "email")), false);
  // Even with a coincidental saved key, a card field gets no profile value.
  assert.equal(profileFieldFor(field("Card number", "cc-number"), ["cardNumber"]), undefined);
  assert.equal(profileFieldFor(field("Postal code", "postal-code"), []), "postalCode");
});

test("the generic fill classifier splits card secrets from billing fields", () => {
  assert.equal(isCardSecretFieldText("cc-number cardNumber"), true);
  assert.equal(isCardSecretFieldText("security code cvv"), true);
  assert.equal(isCardSecretFieldText("expiry date"), true);
  assert.equal(isCardSecretFieldText("billing address country postal code"), false);
  assert.equal(isCardSecretFieldText("cardholder name"), true);
  const source = cardSecretInForeignFrame.toString();
  assert.match(source, /top\.location\.hostname/, "the page probe checks the frame origin");
});

test("every element action refuses a sign-in form that posts to another site", async () => {
  const source = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/native-browser-input.ts", import.meta.url), "utf8"),
  );
  assert.match(source, /refuseForeignLoginForm\(frame, node\.backendNodeId\)/);
  const ready = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/native-browser-input-ready.ts", import.meta.url), "utf8"),
  );
  assert.match(ready, /"FOREIGN_FORM"/);
});
