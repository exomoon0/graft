// A stand-in Graft daemon for CLI tests: writes core-connection.json into a data dir and answers
// the handshake and the few requests `graft record` makes, with empty results.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const RESULTS = {
  "core.settings": { kind: "core.settings.result", browsers: [] },
  "core.film": { kind: "core.film.result", ok: true, beats: [] },
  "core.browser.run": { kind: "core.browser.result", value: [] },
};

export async function startFakeDaemon(dataDir, options = {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((done) => server.once("listening", done));
  const results = { ...RESULTS, ...(options.results ?? {}) };
  const messages = [];
  const inviteToken = "invite-test-token";
  const authorizations = [];
  server.on("connection", (socket, request) => {
    authorizations.push(request.headers.authorization);
    if (options.invite) socket.send(JSON.stringify({ kind: "core.invite", token: inviteToken }));
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      messages.push(message);
      if (options.onMessage) options.onMessage(message, socket);
      if (message.kind === "core.hello") {
        if (options.invite && message.token !== inviteToken) {
          socket.send(JSON.stringify({ kind: "core.refused" }));
          return;
        }
        return socket.send(JSON.stringify({ kind: "core.ready" }));
      }
      const configured = results[message.kind];
      const reply = typeof configured === "function" ? configured(message) : configured;
      if (reply && message.requestId)
        socket.send(JSON.stringify({ ...reply, requestId: message.requestId }));
    });
  });
  mkdirSync(dataDir, { recursive: true });
  const endpoint = `ws://127.0.0.1:${server.address().port}`;
  writeFileSync(join(dataDir, "core-connection.json"), JSON.stringify({ endpoint, token: "test" }));
  return {
    close: () => new Promise((done) => server.close(done)),
    endpoint,
    messages,
    authorizations,
  };
}
