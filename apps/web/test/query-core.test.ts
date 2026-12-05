// Cache policy (F011) and identity recovery (F012), through a real TanStack QueryClient with
// QueryObservers standing in for mounted pages, over a fake API. No DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryRouter } from "react-router";
import { focusManager, onlineManager, QueryObserver, type QueryClient, type QueryKey, type QueryObserverOptions } from "@tanstack/react-query";
import { apiPaths, createApi } from "../src/lib/api.ts";
import { IdentityMismatchError, RepositoryIdentities, SupersededError } from "../src/lib/identity.ts";
import { createQueryClient, forgetRepository, queries } from "../src/lib/query-core.ts";

const OLD = "01a22fa2fca773059f7dec58cbf7d177";
const NEW = "ffffffffffffffffffffffffffffffff";
const h = (n: number) => n.toString(16).padStart(64, "a");
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

/** A fake API whose answers the test changes; counts requests per path; can hold a request until released. */
function world() {
  const state = { head: h(1), id: OLD };
  const calls = new Map<string, number>();
  const held = new Map<string, { release: (id?: string) => void; signal: AbortSignal | undefined }>();
  const hold = new Set<string>();
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const answer = (url: string, id: string): Response => {
    if (url.startsWith(apiPaths.branches("s", "game"))) return json({ repositoryId: id, branches: [{ name: "main", id: "b", latestRevision: state.head, createdAt: null, isDefault: true }] });
    if (url === apiPaths.resolve("s", "game", "main")) return json({ repositoryId: id, branch: "main", revision: state.head });
    if (url === apiPaths.repositories("s")) return json([{ server: "s", name: "game", id }]);
    const tree = /\/tree\/([0-9a-f]{64})/.exec(url);
    if (tree) return json({ repositoryId: id, revision: tree[1], path: "", entries: [] });
    throw new TypeError("Failed to fetch");
  };
  const identities = new RepositoryIdentities();
  const api = createApi(async (url, init) => {
    calls.set(url, (calls.get(url) ?? 0) + 1);
    if (hold.has(url)) {
      // The response is produced when released, with the identity the server had when it answered.
      return new Promise<Response>(resolve => held.set(url, { signal: init.signal ?? undefined, release: (id = state.id) => resolve(answer(url, id)) }));
    }
    return answer(url, state.id);
  }, identities);
  return { state, calls, held, hold, identities, api, q: queries(api), count: (url: string) => calls.get(url) ?? 0 };
}

/** Query options as query-core builds them; the data type is inferred from queryFn. */
type Built<T> = { queryKey: readonly unknown[]; queryFn?: (context: never) => T | Promise<T> };

/** An observer (a mounted "page") on a query. queryOptions' tuple keys are widened to QueryKey. */
const observe = <T,>(client: QueryClient, options: Built<T>) =>
  new QueryObserver<T, Error, T, T, QueryKey>(client, options as unknown as QueryObserverOptions<T, Error, T, T, QueryKey>);

/** Mounts a "page" on a query and resolves with its first settled result. */
async function mount<T>(client: QueryClient, options: Built<T>) {
  const observer = observe(client, options);
  const unsubscribe = observer.subscribe(() => {});
  for (let i = 0; i < 200 && observer.getCurrentResult().isPending; i++) await tick(1);
  return { observer, unsubscribe, result: () => observer.getCurrentResult() };
}

// ---------------------------------------------------------------- F011: branch freshness

test("every navigation has a new location key, even to the same URL (the branch view's visit)", async () => {
  const router = createMemoryRouter([{ path: "*", element: null }], { initialEntries: ["/s/game?branch=main"] });
  const first = router.state.location.key;
  await router.navigate("/s/game?branch=main"); // e.g. "latest on main" while already there
  const second = router.state.location.key;
  await router.navigate("/s/game/tree/" + h(1));
  await router.navigate(-1); // back
  const back = router.state.location.key;
  assert.equal(new Set([first, second]).size, 2);
  assert.equal(back, second, "back restores that entry's key; its query was dropped on unmount, so it resolves again");
  router.dispose();
});

test("entering a branch view resolves the current remote head (/resolve, F051); within a visit the snapshot never changes by itself", async t => {
  const w = world();
  const client = createQueryClient();
  // Mounted as QueryClientProvider mounts it in the app: only a mounted client hears focus and
  // reconnect events (F017). Without mount() the assertions below would hold for any policy.
  client.mount();
  t.after(() => { client.unmount(); client.clear(); });

  const visit1 = await mount(client, w.q.resolve("s", "game", "main", "visit-1"));
  assert.equal(visit1.result().data?.revision, h(1));
  // Control: a query that does refetch on focus and reconnect, to prove the events arrive.
  let controlFetches = 0;
  const control = await mount(client, {
    queryKey: ["control"], queryFn: async () => ++controlFetches, staleTime: 0, refetchOnWindowFocus: true, refetchOnReconnect: true,
  } as Built<number>);

  w.state.head = h(2); // someone pushes
  focusManager.setFocused(false); focusManager.setFocused(true);
  await tick(20);
  assert.equal(controlFetches, 2, "the focus event reached the mounted client");
  onlineManager.setOnline(false); onlineManager.setOnline(true);
  await tick(20);
  assert.equal(controlFetches, 3, "the reconnect event reached the mounted client");
  assert.equal(visit1.result().data?.revision, h(1), "no refetch on focus, reconnect or a timer");
  assert.equal(w.count(apiPaths.resolve("s", "game", "main")), 1);
  control.unsubscribe();

  const visit2 = await mount(client, w.q.resolve("s", "game", "main", "visit-2")); // a new navigation into the branch view
  assert.equal(visit2.result().data?.revision, h(2), "the new visit sees the pushed head");
  assert.equal(visit1.result().data?.revision, h(1), "the open view keeps its snapshot");

  await visit1.observer.refetch(); // only the explicit "Check for newer revisions"
  assert.equal(visit1.result().data?.revision, h(2));

  visit2.unsubscribe();
  await tick(5);
  assert.equal(client.getQueryCache().find({ queryKey: w.q.resolve("s", "game", "main", "visit-2").queryKey }), undefined, "dropped once unused (gcTime 0)");
  w.state.head = h(3);
  const again = await mount(client, w.q.resolve("s", "game", "main", "visit-2")); // e.g. back to that history entry
  assert.equal(again.result().data?.revision, h(3));
  visit1.unsubscribe(); again.unsubscribe();
});

test("the branch list and branch resolution are separate per-visit queries; refreshing the list does not move the head", async t => {
  const w = world();
  const client = createQueryClient();
  t.after(() => client.clear());
  const head = await mount(client, w.q.resolve("s", "game", "main", "visit-1"));
  const list = await mount(client, w.q.branches("s", "game", "visit-1"));
  assert.notDeepEqual(w.q.resolve("s", "game", "main", "visit-1").queryKey, w.q.branches("s", "game", "visit-1").queryKey);
  w.state.head = h(2);
  await list.observer.refetch();
  assert.equal(list.result().data?.branches[0]?.latestRevision, h(2));
  assert.equal(head.result().data?.revision, h(1), "only resolving again changes the head");
  assert.equal(w.count(apiPaths.resolve("s", "game", "main")), 1);
  head.unsubscribe(); list.unsubscribe();
});

test("revision data stays cached across pages; repository lists are fetched each time they are shown", async t => {
  const w = world();
  const client = createQueryClient();
  t.after(() => client.clear());
  const treeUrl = apiPaths.tree("s", "game", h(1), "");

  const a = await mount(client, w.q.tree("s", "game", h(1), ""));
  a.unsubscribe();
  const b = await mount(client, w.q.tree("s", "game", h(1), ""));
  assert.equal(w.count(treeUrl), 1, "a revision listing is never fetched twice");
  b.unsubscribe();

  const l1 = await mount(client, w.q.repositories("s"));
  l1.unsubscribe();
  const l2 = await mount(client, w.q.repositories("s"));
  for (let i = 0; i < 50 && l2.result().isFetching; i++) await tick(1);
  assert.equal(w.count(apiPaths.repositories("s")), 2);
  l2.unsubscribe();
});

// ---------------------------------------------------------------- F012: identity

test("a mismatch seen by an auxiliary query is recorded, announced, and refuses every later response, cached data notwithstanding", async t => {
  const w = world();
  const client = createQueryClient();
  t.after(() => client.clear());
  let notified = 0;
  w.identities.subscribe(() => { notified++; });

  const page = await mount(client, w.q.tree("s", "game", h(1), "")); // the pinned view's content, now cached
  assert.equal(page.result().data?.repositoryId, OLD);

  w.state.id = NEW; // the repository is recreated under the same name
  const selector = await mount(client, w.q.branches("s", "game", "visit-1")); // the pinned view's branch selector
  assert.ok(selector.result().error instanceof IdentityMismatchError);
  assert.equal(notified, 1, "subscribers (RepoGuard, the repository list) are told");
  assert.equal(w.identities.conflict("s", "game"), selector.result().error, "the conflict is recorded for every view of the repository");
  assert.equal(w.identities.serverConflict("s"), selector.result().error);
  assert.equal(page.result().data?.repositoryId, OLD, "the cached listing is still in the cache; RepoGuard hides it because a conflict is recorded");

  w.state.id = OLD; // even a response from the old repository is refused while the conflict stands
  await assert.rejects(w.api.tree("s", "game", h(2), ""), IdentityMismatchError);
  await assert.rejects(w.api.repositories("s"), IdentityMismatchError);
  page.unsubscribe(); selector.unsubscribe();
});

test("starting over cancels requests in flight, drops the cache, and a late response cannot re-establish the old identity", async t => {
  const w = world();
  const client = createQueryClient();
  t.after(() => client.clear());

  await w.api.branches("s", "game"); // OLD is expected
  w.state.id = NEW;
  await assert.rejects(w.api.tree("s", "game", h(1), ""), IdentityMismatchError);

  // A request issued before starting over, still in flight.
  const lateUrl = apiPaths.tree("s", "game", h(9), "");
  w.hold.add(lateUrl);
  const late = observe(client, w.q.tree("s", "game", h(9), ""));
  const unsubscribeLate = late.subscribe(() => {});
  for (let i = 0; i < 50 && !w.held.has(lateUrl); i++) await tick(1);
  const inFlight = w.held.get(lateUrl)!;

  forgetRepository(client, w.identities, "s", "game");
  assert.equal(inFlight.signal?.aborted, true, "the request in flight was cancelled");
  assert.equal(w.identities.conflict("s", "game"), undefined);
  assert.equal(client.getQueryCache().findAll({ queryKey: ["repo", "s", "game"] }).length, 0, "nothing about the repository is cached");

  inFlight.release(OLD); // the old repository's answer arrives anyway
  await tick(10);
  assert.equal(w.identities.get("s", "game"), undefined, "the late response did not re-establish the old id");

  w.hold.clear();
  const fresh = await mount(client, w.q.tree("s", "game", h(1), ""));
  assert.equal(fresh.result().data?.repositoryId, NEW);
  assert.equal(w.identities.get("s", "game"), NEW);
  unsubscribeLate(); fresh.unsubscribe();
});

test("a response superseded by starting over is refused even when it was not cancelled; a still-mounted query asks again once", async t => {
  const w = world();
  const client = createQueryClient();
  t.after(() => client.clear());
  const url = apiPaths.tree("s", "game", h(4), "");
  w.hold.add(url);
  const observer = observe(client, w.q.tree("s", "game", h(4), ""));
  const unsubscribe = observer.subscribe(() => {});
  for (let i = 0; i < 50 && !w.held.has(url); i++) await tick(1);
  const first = w.held.get(url)!;

  w.identities.forgetServer("s"); // epoch advances; the query itself is left in place
  w.hold.clear();
  first.release(OLD);
  for (let i = 0; i < 100 && observer.getCurrentResult().isFetching; i++) await tick(1);
  assert.equal(w.count(url), 2, "retried once under the new epoch");
  assert.equal(observer.getCurrentResult().data?.repositoryId, OLD, "the retry's answer is accepted as the new first id");
  await assert.rejects((async () => { const t0 = w.identities.ticket("s"); w.identities.forget("s", "x"); w.identities.check("s", "x", OLD, t0); })(), SupersededError);
  unsubscribe();
});
