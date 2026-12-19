// Zero-config P2P pairing and encrypted tunnel protocol: a one-time ticket (15 min, single use)
// establishes a mutually authenticated, end-to-end encrypted link between two daemons across
// NAT/firewalls (direct when reachable, otherwise a free relay such as a cloudflared quick
// tunnel). Only bounded presence and on-demand RPC cross the link; no blanket cookie/history/
// bookmark sync ever rides it. Tickets and credentials are secrets and are never logged.
import { z } from "zod";

export const PAIRING_TICKET_PREFIX = "graft-pair:";
export const PAIRING_TICKET_TTL_MS = 15 * 60_000;
export const PAIRING_MAX_TICKET_CHARS = 8192;
export const PAIRING_PROTOCOL_VERSION = 1;
export const PAIRING_PATH = "/pair/v1";

export const PairingCapabilitiesSchema = z
  .object({
    direct: z.boolean(),
    relay: z.boolean(),
  })
  .strict();
export type PairingCapabilities = z.infer<typeof PairingCapabilitiesSchema>;

export const PairingTicketSchema = z
  .object({
    v: z.literal(1),
    ticketId: z.string().min(8).max(64),
    nodeId: z.string().min(32).max(128),
    hostName: z.string().min(1).max(120),
    secret: z.string().min(32).max(256),
    expiresAt: z.number().int().nonnegative(),
    direct: z.array(z.string().min(1).max(2048)).max(16),
    relay: z.string().min(1).max(2048).optional(),
    capabilities: PairingCapabilitiesSchema,
    relayDetail: z.string().max(300).optional(),
  })
  .strict();
export type PairingTicket = z.infer<typeof PairingTicketSchema>;

export const PairingHelloSchema = z
  .object({
    type: z.literal("pair.hello"),
    v: z.literal(1),
    ticketId: z.string().min(8).max(64),
    clientNodeId: z.string().min(32).max(128),
    clientEphemeralPub: z.string().min(32).max(128),
    clientNonce: z.string().min(16).max(128),
    clientName: z.string().min(1).max(120).optional(),
    clientHostName: z.string().min(1).max(120).optional(),
  })
  .strict();
export type PairingHello = z.infer<typeof PairingHelloSchema>;

export const PairingResumeSchema = z
  .object({
    type: z.literal("pair.resume"),
    v: z.literal(1),
    deviceId: z.string().min(8).max(80),
    clientNodeId: z.string().min(32).max(128),
    clientEphemeralPub: z.string().min(32).max(128),
    clientNonce: z.string().min(16).max(128),
  })
  .strict();
export type PairingResume = z.infer<typeof PairingResumeSchema>;

export const PairingChallengeSchema = z
  .object({
    type: z.literal("pair.challenge"),
    v: z.literal(1),
    serverNodeId: z.string().min(32).max(128),
    serverEphemeralPub: z.string().min(32).max(128),
    serverNonce: z.string().min(16).max(128),
    proof: z.string().min(32).max(256),
  })
  .strict();
export type PairingChallenge = z.infer<typeof PairingChallengeSchema>;

export const PairingAuthSchema = z
  .object({
    type: z.literal("pair.auth"),
    v: z.literal(1),
    proof: z.string().min(32).max(256),
  })
  .strict();
export type PairingAuth = z.infer<typeof PairingAuthSchema>;

export const PairingAcceptedSchema = z
  .object({
    type: z.literal("pair.accepted"),
    v: z.literal(1),
    deviceId: z.string().min(8).max(80),
    credential: z.string().min(32).max(256),
    serverHostName: z.string().min(1).max(120),
    grantPublicKey: z.string().min(32).max(256),
  })
  .strict();
export type PairingAccepted = z.infer<typeof PairingAcceptedSchema>;

export const PairingResumedSchema = z
  .object({
    type: z.literal("pair.resumed"),
    v: z.literal(1),
    serverHostName: z.string().min(1).max(120),
    grantPublicKey: z.string().min(32).max(256),
  })
  .strict();
export type PairingResumed = z.infer<typeof PairingResumedSchema>;

export const PairingEncryptedFrameSchema = z
  .object({
    v: z.literal(1),
    d: z
      .string()
      .min(1)
      .max(8 * 1024 * 1024),
  })
  .strict();
export type PairingEncryptedFrame = z.infer<typeof PairingEncryptedFrameSchema>;

export const PairedTabSchema = z
  .object({
    tabId: z.number().int().nonnegative().max(2_147_483_647),
    url: z.string().max(2048),
    site: z.string().max(253),
    active: z.boolean().optional(),
  })
  .strict();
export type PairedTab = z.infer<typeof PairedTabSchema>;

export const PairedProfileSchema = z
  .object({
    profileId: z.string().min(1).max(120),
    profileName: z.string().max(120).optional(),
    tabs: z.array(PairedTabSchema).max(256),
  })
  .strict();
export type PairedProfile = z.infer<typeof PairedProfileSchema>;

export const PairedPresenceSchema = z
  .object({
    type: z.literal("presence"),
    hostName: z.string().min(1).max(120),
    profiles: z.array(PairedProfileSchema).max(32),
    sentAt: z.number().int().nonnegative(),
  })
  .strict();
export type PairedPresence = z.infer<typeof PairedPresenceSchema>;

export const PAIR_RPC_METHODS = [
  "source.list",
  "source.observe",
  "source.export",
  "source.ping",
] as const;
export type PairRpcMethod = (typeof PAIR_RPC_METHODS)[number];

export const PairRpcRequestSchema = z
  .object({
    type: z.literal("rpc"),
    id: z.string().min(1).max(80),
    method: z.enum(PAIR_RPC_METHODS),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type PairRpcRequest = z.infer<typeof PairRpcRequestSchema>;

export const PairRpcResultSchema = z
  .object({
    type: z.literal("rpc.result"),
    id: z.string().min(1).max(80),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type PairRpcResult = z.infer<typeof PairRpcResultSchema>;

export const PairStreamOpenSchema = z
  .object({
    type: z.literal("stream.open"),
    streamId: z.string().min(1).max(80),
    target: z.literal("core"),
  })
  .strict();
export type PairStreamOpen = z.infer<typeof PairStreamOpenSchema>;

export const PairStreamOpenedSchema = z
  .object({
    type: z.literal("stream.opened"),
    streamId: z.string().min(1).max(80),
  })
  .strict();
export type PairStreamOpened = z.infer<typeof PairStreamOpenedSchema>;

export const PairStreamDataSchema = z
  .object({
    type: z.literal("stream.data"),
    streamId: z.string().min(1).max(80),
    data: z.string().max(4 * 1024 * 1024),
  })
  .strict();
export type PairStreamData = z.infer<typeof PairStreamDataSchema>;

export const PairStreamCloseSchema = z
  .object({
    type: z.literal("stream.close"),
    streamId: z.string().min(1).max(80),
  })
  .strict();
export type PairStreamClose = z.infer<typeof PairStreamCloseSchema>;

export const PairStreamErrorSchema = z
  .object({
    type: z.literal("stream.error"),
    streamId: z.string().min(1).max(80),
    error: z.string().max(2000),
  })
  .strict();
export type PairStreamError = z.infer<typeof PairStreamErrorSchema>;

export const PairPingSchema = z
  .object({ type: z.literal("ping"), at: z.number().int().nonnegative() })
  .strict();
export type PairPing = z.infer<typeof PairPingSchema>;

export const CorePairRequestSchema = z
  .object({
    kind: z.literal("core.pair"),
    requestId: z.string().uuid(),
    action: z.enum(["create", "join", "status", "revoke"]),
    ticket: z.string().min(1).max(PAIRING_MAX_TICKET_CHARS).optional(),
    name: z.string().min(1).max(120).optional(),
    direct: z.array(z.string().min(1).max(2048)).max(16).optional(),
    relay: z.boolean().optional(),
    deviceId: z.string().min(1).max(80).optional(),
  })
  .strict();
export type CorePairRequest = z.infer<typeof CorePairRequestSchema>;

export const CorePairResultSchema = z
  .object({
    kind: z.literal("core.pair.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    action: z.string().max(40).optional(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CorePairResult = z.infer<typeof CorePairResultSchema>;
