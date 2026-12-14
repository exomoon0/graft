import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import {
  ImapOtpError,
  extractBodyText,
  extractOtpFromMessage,
  extractOtpFromText,
  fetchOtpViaImap,
  parseMailHeaders,
  selectCandidates,
} from "../dist/imap-otp.js";
const PASSWORD = "correct-horse-battery-staple-test-only";
const NOW_MS = Date.parse("2026-12-12T10:00:00Z");
test("extracts a digit code placed after OTP wording", () => {
  const code = extractOtpFromMessage({
    subject: "Your verification code",
    from: "Security <security@example.com>",
    bodyText: "Your verification code is 482913. It expires soon.",
  });
  assert.equal(code, "482913");
});
test("extracts a code placed before the OTP wording", () => {
  assert.equal(extractOtpFromText("482913 is your verification code. Do not share it."), "482913");
});
test("extracts an alphanumeric code after a colon", () => {
  assert.equal(extractOtpFromText("Use this OTP: AB12CD to sign in."), "AB12CD");
});
test("extracts spaced single digits as one code", () => {
  assert.equal(extractOtpFromText("Your verification code: 4 8 2 9 1 3"), "482913");
});
test("returns null for order amounts, dates, and long references without OTP wording", () => {
  const text = "Order placed 2026-12-12, total $1,499.00, reference 987654321, expires 12/12/2026.";
  assert.equal(extractOtpFromText(text), null);
  assert.equal(extractOtpFromText(text, { allowBare: false }), null);
});
test("does not jump from a keyword across unrelated words to a date or amount", () => {
  assert.equal(
    extractOtpFromText("The verification code expires on 2026-12-31; your total is $4829.13."),
    null,
  );
});
test("bare codes require the allow-bare tier (sender/subject filter context)", () => {
  const text = "A message arrived. 731905";
  assert.equal(extractOtpFromText(text), null);
  assert.equal(extractOtpFromText(text, { allowBare: true }), "731905");
  // A bare year is never treated as a code in the keyword-free tier.
  assert.equal(extractOtpFromText("Sent in 2026 from the archive.", { allowBare: true }), null);
});
test("subject keyword context enables the bare tier inside a message", () => {
  const code = extractOtpFromMessage({
    subject: "Your login code",
    from: "noreply@example.com",
    bodyText: "Here is the number you requested: 204816",
  });
  assert.equal(code, "204816");
});
test("decodes encoded-word From and Subject headers", () => {
  const headers = parseMailHeaders(
    [
      "From: =?UTF-8?Q?Example_Security?= <security@example.com>",
      "Subject: =?UTF-8?Q?Your_verification_code?=",
      "Date: Fri, 12 Dec 2026 09:59:30 +0000",
      "",
      "",
    ].join("\r\n"),
  );
  assert.equal(headers.from, "Example Security <security@example.com>");
  assert.equal(headers.subject, "Your verification code");
});
test("extracts text from a base64 multipart body without leaking other parts", () => {
  const plain = Buffer.from("Your verification code is 918273. BODY_MARKER_TEXT", "utf8").toString(
    "base64",
  );
  const html = Buffer.from("<p>Your verification code is 000000</p>", "utf8").toString("base64");
  const raw = [
    "From: security@example.com",
    "Subject: Your verification code",
    "Content-Type: multipart/alternative; boundary=BB",
    "",
    "--BB",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    plain,
    "--BB",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    html,
    "--BB--",
    "",
  ].join("\r\n");
  const bodyText = extractBodyText(raw);
  assert.match(bodyText, /918273/);
  assert.equal(
    extractOtpFromMessage({
      subject: "Your verification code",
      from: "security@example.com",
      bodyText,
    }),
    "918273",
  );
});
test("quoted-printable and HTML bodies are decoded for extraction only", () => {
  const qp =
    "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nYour OTP is 55=\r\n4813";
  assert.match(extractBodyText(qp), /554813/);
  const html = "Content-Type: text/html\r\n\r\n<p>Your verification code is <b>664210</b></p>";
  assert.equal(extractOtpFromText(extractBodyText(html)), "664210");
});
test("window, sender, and subject filters select only matching candidates", () => {
  const candidates = [
    {
      seq: 1,
      uid: 101,
      date: new Date("2026-12-12T09:50:00Z"),
      internalDate: null,
      from: "security@example.com",
      subject: "Your verification code",
    },
    {
      seq: 2,
      uid: 102,
      date: new Date("2026-12-12T09:59:30Z"),
      internalDate: null,
      from: "Security <security@example.com>",
      subject: "Your verification code",
    },
    {
      seq: 3,
      uid: 103,
      date: new Date("2026-12-12T09:59:45Z"),
      internalDate: null,
      from: "newsletter@example.com",
      subject: "Weekly digest",
    },
  ];
  const inWindow = selectCandidates(candidates, { windowSeconds: 120, now: NOW_MS });
  assert.deepEqual(
    inWindow.map((c) => c.seq),
    [3, 2],
  );
  const bySender = selectCandidates(candidates, {
    windowSeconds: 120,
    now: NOW_MS,
    from: "SECURITY@example.com",
  });
  assert.deepEqual(
    bySender.map((c) => c.seq),
    [2],
  );
  const bySubject = selectCandidates(candidates, {
    windowSeconds: 120,
    now: NOW_MS,
    subject: "verification",
  });
  assert.deepEqual(
    bySubject.map((c) => c.seq),
    [2],
  );
});
function rawMessage(message) {
  return [
    `Date: ${message.dateHeader}`,
    `From: ${message.from}`,
    `Subject: ${message.subject}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    message.body,
    "",
  ].join("\r\n");
}
function headerBlock(message) {
  return [
    `Date: ${message.dateHeader}`,
    `From: ${message.from}`,
    `Subject: ${message.subject}`,
    "",
    "",
  ].join("\r\n");
}
function literalLine(prefix, payload) {
  return `${prefix} {${Buffer.byteLength(payload)}}\r\n${payload}\r\n)\r\n`;
}
function fakeFetchReply(socket, tag, rest, messages) {
  if (rest.includes("HEADER.FIELDS")) {
    for (const message of messages) {
      socket.write(
        literalLine(
          `* ${message.seq} FETCH (UID ${message.uid} INTERNALDATE "${message.internalDate}" BODY[HEADER.FIELDS (DATE FROM SUBJECT)]`,
          headerBlock(message),
        ),
      );
    }
    socket.write(`${tag} OK FETCH done\r\n`);
    return;
  }
  const seq = Number(/^FETCH (\d+)/.exec(rest)?.[1] ?? "0");
  const message = messages.find((m) => m.seq === seq);
  if (!message) {
    socket.write(`${tag} NO no such message\r\n`);
    return;
  }
  socket.write(
    literalLine(`* ${message.seq} FETCH (UID ${message.uid} BODY[]`, rawMessage(message)),
  );
  socket.write(`${tag} OK FETCH done\r\n`);
}

function fakeReply(socket, line, messages, options) {
  const tag = line.split(" ")[0];
  const rest = line.slice(tag.length + 1);
  if (rest.startsWith("LOGIN")) {
    if (options.loginOk === false) {
      // Deliberately echo the password so the scrub test is real.
      socket.write(`${tag} NO [AUTHENTICATIONFAILED] rejected password "${PASSWORD}"\r\n`);
    } else {
      socket.write(`${tag} OK LOGIN done\r\n`);
    }
  } else if (rest.startsWith("EXAMINE")) {
    socket.write(
      `* ${messages.length} EXISTS\r\n* FLAGS (\\Seen \\Answered)\r\n${tag} OK [READ-ONLY] EXAMINE done\r\n`,
    );
  } else if (rest.startsWith("SEARCH")) {
    const seqs = messages.map((m) => m.seq).join(" ");
    socket.write(`* SEARCH${seqs ? ` ${seqs}` : ""}\r\n${tag} OK SEARCH done\r\n`);
  } else if (rest.startsWith("FETCH")) {
    fakeFetchReply(socket, tag, rest, messages);
  } else if (rest.startsWith("LOGOUT")) {
    socket.write(`* BYE logging out\r\n${tag} OK LOGOUT done\r\n`);
  } else {
    socket.write(`${tag} BAD unknown command\r\n`);
  }
}

async function startFakeImap(messages, options = {}) {
  const commands = [];
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write("* OK fake IMAP ready\r\n");
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      let at = buffered.indexOf("\r\n");
      while (at !== -1) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 2);
        at = buffered.indexOf("\r\n");
        if (!line) continue;
        commands.push(line);
        fakeReply(socket, line, messages, options);
      }
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    port,
    commands,
    close: () =>
      new Promise((resolveClose) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolveClose());
      }),
  };
}
const FRESH = {
  seq: 2,
  uid: 102,
  dateHeader: "Fri, 12 Dec 2026 09:59:30 +0000",
  internalDate: "12-Dec-2026 09:59:30 +0000",
  from: "Example Security <security@example.com>",
  subject: "Your verification code",
  body: "Your verification code is 482913. BODY_MARKER_SHOULD_NOT_LEAK",
};
const STALE = {
  seq: 1,
  uid: 101,
  dateHeader: "Fri, 12 Dec 2026 09:50:00 +0000",
  internalDate: "12-Dec-2026 09:50:00 +0000",
  from: "Example Security <security@example.com>",
  subject: "Your verification code",
  body: "Your verification code is 111111. BODY_MARKER_SHOULD_NOT_LEAK",
};
test("fake IMAP end-to-end: newest in-window code, PEEK-only, clean logout", async () => {
  const fake = await startFakeImap([STALE, FRESH]);
  try {
    const result = await fetchOtpViaImap({
      host: "127.0.0.1",
      port: fake.port,
      secure: false,
      user: "me@example.com",
      password: PASSWORD,
      windowSeconds: 120,
      now: () => NOW_MS,
      timeoutMs: 5_000,
    });
    assert.deepEqual(result, {
      found: true,
      code: "482913",
      from: "Example Security <security@example.com>",
      timestamp: "2026-12-12T09:59:30.000Z",
    });
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes("BODY_MARKER_SHOULD_NOT_LEAK"), "message body must not leak");
    assert.ok(!serialized.includes(PASSWORD), "password must not appear in output");
    const joined = fake.commands.join("\n");
    assert.match(joined, /LOGIN /);
    assert.match(joined, /EXAMINE "INBOX"/);
    assert.match(joined, /SEARCH SINCE \d{2}-[A-Z][a-z]{2}-\d{4}/);
    assert.match(joined, /BODY\.PEEK\[HEADER\.FIELDS \(DATE FROM SUBJECT\)\]/);
    assert.match(joined, /FETCH 2 \(BODY\.PEEK\[\]\)/);
    assert.match(joined, /LOGOUT/);
    assert.doesNotMatch(joined, /\b(STORE|COPY|MOVE|EXPUNGE|DELETE|CHECK)\b/);
    // The stale message is outside the window: its body is never fetched.
    assert.doesNotMatch(joined, /FETCH 1 \(BODY\.PEEK\[\]\)/);
  } finally {
    await fake.close();
  }
});
test("fake IMAP no-match returns a clean empty result without body leakage", async () => {
  const noCode = {
    ...FRESH,
    body: "Your receipt is ready. BODY_MARKER_SHOULD_NOT_LEAK",
  };
  const fake = await startFakeImap([noCode]);
  try {
    const result = await fetchOtpViaImap({
      host: "127.0.0.1",
      port: fake.port,
      secure: false,
      user: "me@example.com",
      password: PASSWORD,
      windowSeconds: 120,
      now: () => NOW_MS,
      timeoutMs: 5_000,
    });
    assert.deepEqual(result, { found: false, code: null, from: null, timestamp: null });
    assert.ok(!JSON.stringify(result).includes("BODY_MARKER_SHOULD_NOT_LEAK"));
  } finally {
    await fake.close();
  }
});
test("authentication failure is scrubbed of the echoed password", async () => {
  const fake = await startFakeImap([FRESH], { loginOk: false });
  try {
    await assert.rejects(
      fetchOtpViaImap({
        host: "127.0.0.1",
        port: fake.port,
        secure: false,
        user: "me@example.com",
        password: PASSWORD,
        now: () => NOW_MS,
        timeoutMs: 5_000,
      }),
      (error) => {
        assert.ok(error instanceof ImapOtpError);
        assert.equal(error.code, "AUTH_FAILED");
        assert.ok(!error.message.includes(PASSWORD), "password must not appear in errors");
        return true;
      },
    );
    // No EXAMINE/SEARCH/FETCH may follow a failed LOGIN.
    assert.equal(fake.commands.length, 1);
  } finally {
    await fake.close();
  }
});
test("missing credentials fail before any connection is attempted", async () => {
  // Port 1 is unreachable; a MISSING_CREDENTIALS error proves no dial happened.
  await assert.rejects(
    fetchOtpViaImap({
      host: "127.0.0.1",
      port: 1,
      secure: false,
      user: "me@example.com",
      password: "",
    }),
    (error) => {
      assert.ok(error instanceof ImapOtpError);
      assert.equal(error.code, "MISSING_CREDENTIALS");
      return true;
    },
  );
});
