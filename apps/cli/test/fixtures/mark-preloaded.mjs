/**
 * A preload for NODE_OPTIONS=--import in tests: it only marks the process it ran in, so a
 * test can tell whether NODE_OPTIONS reached a worker (it must not: worker-environment.ts).
 */
globalThis.LOREHUB_PRELOADED = true;
