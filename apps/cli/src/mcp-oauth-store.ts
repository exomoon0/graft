import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { graftDataDirectory } from "@graft/location";

// Persistent OAuth state for `graft mcp --http`: dynamically registered clients, grants and hashed
// access/refresh tokens. Only SHA-256 hashes are stored, in a 0600 file in Graft's data directory.

export type OAuthClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: OAuthClientAuthMethod;
  scope: string;
  secretHash?: string;
  createdAt: number;
}

export interface OAuthTokenRecord {
  hash: string;
  kind: "access" | "refresh";
  grantId: string;
  clientId: string;
  clientName: string;
  scope: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
}

interface OAuthState {
  version: 1;
  clients: OAuthClientRecord[];
  tokens: OAuthTokenRecord[];
}

function oauthPath(directory = graftDataDirectory()): string {
  return join(directory, "mcp-oauth.json");
}

function emptyState(): OAuthState {
  return { version: 1, clients: [], tokens: [] };
}

async function readState(directory?: string): Promise<OAuthState> {
  try {
    const saved = JSON.parse(await readFile(oauthPath(directory), "utf8")) as Partial<OAuthState>;
    return {
      version: 1,
      clients: Array.isArray(saved.clients) ? saved.clients : [],
      tokens: Array.isArray(saved.tokens) ? saved.tokens : [],
    };
  } catch {
    return emptyState();
  }
}

async function writeState(state: OAuthState, directory?: string): Promise<void> {
  const path = oauthPath(directory);
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  await chmod(path, 0o600);
}

export type RefreshRotation =
  { status: "ok"; record: OAuthTokenRecord } | { status: "missing" | "reused" | "wrong-kind" };

export class OAuthStore {
  private state: OAuthState | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly directory?: string) {}

  private async loaded(): Promise<OAuthState> {
    if (!this.state) this.state = await readState(this.directory);
    return this.state;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  addClient(client: OAuthClientRecord): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      state.clients = state.clients.filter((entry) => entry.clientId !== client.clientId);
      state.clients.push(client);
      await writeState(state, this.directory);
    });
  }

  getClient(clientId: string): Promise<OAuthClientRecord | undefined> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      return state.clients.find((entry) => entry.clientId === clientId);
    });
  }

  addTokens(records: OAuthTokenRecord[]): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      state.tokens.push(...records);
      await writeState(state, this.directory);
    });
  }

  getToken(hash: string): Promise<OAuthTokenRecord | undefined> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      return state.tokens.find((entry) => entry.hash === hash);
    });
  }

  /** Marks one token revoked; a refresh token revokes its whole grant (disconnect). */
  revokeToken(hash: string): Promise<{ record?: OAuthTokenRecord; grantRevoked: boolean }> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      const record = state.tokens.find((entry) => entry.hash === hash);
      if (!record) return { grantRevoked: false };
      const now = Date.now();
      if (record.kind === "refresh") {
        this.revokeGrantTokens(state, record.grantId, now);
        await writeState(state, this.directory);
        return { record, grantRevoked: true };
      }
      if (!record.revokedAt) record.revokedAt = now;
      await writeState(state, this.directory);
      return { record, grantRevoked: false };
    });
  }

  revokeGrant(grantId: string): Promise<number> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      const count = this.revokeGrantTokens(state, grantId, Date.now());
      if (count > 0) await writeState(state, this.directory);
      return count;
    });
  }

  /** Rotates a refresh token; presenting an already-revoked refresh token kills the grant. */
  rotateRefresh(oldHash: string, replacements: OAuthTokenRecord[]): Promise<RefreshRotation> {
    return this.enqueue(async () => {
      const state = await this.loaded();
      const record = state.tokens.find((entry) => entry.hash === oldHash);
      if (!record) return { status: "missing" };
      if (record.kind !== "refresh") return { status: "wrong-kind" };
      const now = Date.now();
      if (record.revokedAt) {
        this.revokeGrantTokens(state, record.grantId, now);
        await writeState(state, this.directory);
        return { status: "reused" };
      }
      if (record.expiresAt <= now) {
        record.revokedAt = now;
        await writeState(state, this.directory);
        return { status: "missing" };
      }
      record.revokedAt = now;
      state.tokens.push(...replacements);
      await writeState(state, this.directory);
      return { status: "ok", record };
    });
  }

  private revokeGrantTokens(state: OAuthState, grantId: string, now: number): number {
    let count = 0;
    for (const token of state.tokens) {
      if (token.grantId === grantId && !token.revokedAt) {
        token.revokedAt = now;
        count += 1;
      }
    }
    return count;
  }
}
