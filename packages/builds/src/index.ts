/**
 * @lorehub/builds: the rules of game builds (docs/builds.md) that the API, the job store and the
 * builder share. Pure: no SDK, HTTP, database or filesystem.
 */
export { ENGINES, PLATFORMS, RECIPE_VERSION, RecipeError, parseRecipe, recipeKey } from "./recipe.ts";
export type { Engine, Platform, Recipe } from "./recipe.ts";
export { BUILD_FAILURES, BUILD_STATES, PHASE, SKIPPED, TRIGGERS, isActive, isBuildFailure } from "./states.ts";
export type { BuildFailure, BuildState, Trigger } from "./states.ts";
export { HIDDEN_PATH, MAX_SUMMARY_CHARS, plainText, summaryText, withoutLocalPaths } from "./text.ts";
export { planRetention } from "./retention.ts";
export type { KeptPackage, RetentionPlan, RetentionRules } from "./retention.ts";
export * from "./protocol.ts";
