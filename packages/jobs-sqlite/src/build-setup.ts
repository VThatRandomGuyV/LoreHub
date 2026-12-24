/**
 * What a repository's owner may set up to be built (docs/builds.md, "Letting owners set up builds").
 * The operator's permission names the repository, by id, and fixes everything but the engine's
 * version, the project's directory and the preset. This one rule answers the page and guards the
 * write, which asks it again in its own transaction.
 */
import { createHash } from "node:crypto";
import { PLATFORMS, type Engine, type Platform } from "@lorehub/builds";
import type { BuildConfiguration, BuildRepository } from "./build-store.ts";

export interface BuildPermission extends BuildRepository {
  /** As listed when the operator gave the permission (display only). */
  repositoryName: string;
  /** The branch the operator trusts. */
  branch: string;
  engine: Engine;
  platforms: readonly Platform[];
  timeoutMs: number;
  /** New targets build every new head, and owners may change targets that do. */
  automatic: boolean;
  allowedAt: number;
}

export interface OwnerSetup {
  permission: BuildPermission;
  /** Changes with the permission and with every target of the repository. A write is refused unless it was made from the present one. */
  version: string;
  /** The platforms a target can be added for. It is named after its platform. */
  addable: readonly Platform[];
  /** The targets an owner may change. The others are the operator's. */
  editable: readonly BuildConfiguration[];
}

/**
 * - A target can be **added** for an allowed platform that nothing builds yet from the trusted
 *   branch with this engine, and whose name is free. One with another time limit is in the way too:
 *   a second one beside it would be ambiguous.
 * - A target can be **changed** if it is the only one that has the permission's branch, engine,
 *   platform and time limit, and, if it builds automatically, the permission covers that. One that
 *   carries another platform's name is left to the operator.
 */
export function ownerSetup(permission: BuildPermission, targets: readonly BuildConfiguration[]): OwnerSetup {
  const { branch, engine, platforms, timeoutMs, automatic } = permission;
  const building = (platform: Platform) => targets.filter(t => t.branch === branch && t.recipe.engine === engine && t.recipe.platform === platform);
  const misnamed = (t: BuildConfiguration) => t.name !== t.recipe.platform && (PLATFORMS as readonly string[]).includes(t.name);
  return {
    permission,
    version: createHash("sha256").update(JSON.stringify([
      branch, engine, platforms, timeoutMs, automatic, targets.map(t => [t.id, t.name, t.branch, t.recipe, t.timeoutMs, t.automatic]),
    ])).digest("hex"),
    addable: platforms.filter(p => building(p).length === 0 && !targets.some(t => t.name === p)),
    editable: platforms.flatMap(p => {
      const same = building(p).filter(t => t.timeoutMs === timeoutMs), [only] = same;
      return only && same.length === 1 && !misnamed(only) && (automatic || !only.automatic) ? [only] : [];
    }),
  };
}
