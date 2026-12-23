/**
 * The builder protocol, version 1 (docs/builds.md, "Builder protocol"): what the builder and the
 * API's builder listener send each other. Every request is a POST under /builder/v1/ with the
 * builder's bearer token; every request about a build also carries the lease token of its claim.
 */
import type { Engine, Recipe } from "./recipe.ts";

export const BUILDER_PROTOCOL = 1;
export const PROTOCOL_HEADER = "x-lorehub-protocol";
export const LEASE_TOKEN_HEADER = "x-lorehub-lease-token";
/** Where a part of the log or package goes: it must equal the bytes received so far. */
export const OFFSET_HEADER = "x-lorehub-offset";

/** A claimed build is the builder's for this long after its last heartbeat. */
export const LEASE_MS = 60_000;
export const HEARTBEAT_MS = 5_000;
export const CLAIM_INTERVAL_MS = 5_000;
/** One part of a package or log. A part is one request, so a slow link never meets the request timeout with a whole game. */
export const MAX_PACKAGE_PART_BYTES = 8 * 1024 * 1024;
export const MAX_LOG_PART_BYTES = 256 * 1024;
/** A build's whole log. The builder leaves out the middle of a longer one. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

/** The engine versions a builder can run now. */
export type InstalledEngines = Partial<Record<Engine, string[]>>;

export interface ClaimRequest {
  protocol: typeof BUILDER_PROTOCOL;
  /** Keys of the Lore servers the builder is configured for. */
  servers: string[];
  engines: InstalledEngines;
}

export interface ClaimedBuild {
  id: string;
  /** Server key: the builder maps it to its own configuration, and never gets a URL or credential from the API. */
  server: string;
  repositoryId: string;
  /** For the log only. */
  repositoryName: string;
  revision: string;
  recipe: Recipe;
  /** The whole build's time limit. */
  timeoutMs: number;
  maxPackageBytes: number;
}

export interface ClaimAnswer { build: ClaimedBuild; leaseToken: string }
export interface HeartbeatAnswer { cancel: boolean }
/** Bytes received so far: also in a 409 `offset` refusal, so the builder can go on from there. */
export interface PartAnswer { size: number }

export interface ResultRequest {
  leaseToken: string;
  /** The package as the builder read it. The API compares both with the bytes it has. */
  bytes: number;
  sha256: string;
  /** The version string the engine printed. */
  engineBuild: string;
  /** Engine errors that did not stop the build. */
  warnings: number;
}

/** `cancelled`: the build ended because the API asked for it. */
export interface FailureRequest { leaseToken: string; code: string; summary?: string; engineBuild?: string }
