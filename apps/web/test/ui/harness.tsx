/**
 * Renders the real app (AppRoutes, pages, query cache, identity registry, API client) over a
 * FakeLoreHub. The router is a declarative MemoryRouter, the in-memory twin of the BrowserRouter
 * main.tsx uses, so navigation is batched with other updates as in the app. A probe inside it
 * gives the test navigation (paths, back, forward) and the current location.
 */
import { Profiler, StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router";
import { AppRoutes } from "../../src/App.tsx";
import { createServices, ServicesProvider, type Services } from "../../src/queries.ts";
import type { PollClock } from "../../src/lib/processing.ts";
import type { FakeLoreHub } from "./fake-api.ts";

export interface Rendered {
  services: Services;
  /** Navigates as a link or history step would (a new location key for a path; -1 back, 1 forward). */
  go(to: string | number): Promise<void>;
  /** The current location as path and query. */
  location(): string;
}

export interface RenderOptions {
  /**
   * Render in StrictMode, as main.tsx does in development. StrictMode mounts every component
   * twice; the first mount's requests are cancelled and asked again, so request counts double.
   * Off by default, so counts are those of a production build.
   */
  strict?: boolean;
  /**
   * Runs synchronously after every React commit, in the commit phase: what it reads from the
   * DOM is exactly what the user could see at that moment, including commits that a later
   * effect replaces within the same act().
   */
  onCommit?: () => void;
  /** The report status polling's timers (stage 5); the browser's by default. */
  clock?: PollClock;
}

const mounted: Array<() => void> = [];

export function renderApp(fake: FakeLoreHub, path: string, options: RenderOptions = {}): Rendered {
  const services = createServices(fake.fetch, options.clock);
  const probe: { navigate?: NavigateFunction; location?: string } = {};
  function Probe() {
    probe.navigate = useNavigate();
    const l = useLocation();
    probe.location = l.pathname + l.search;
    return null;
  }
  let app = (
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={[path]}>
        <Probe />
        <AppRoutes />
      </MemoryRouter>
    </ServicesProvider>
  );
  if (options.onCommit) app = <Profiler id="app" onRender={options.onCommit}>{app}</Profiler>;
  render(options.strict ? <StrictMode>{app}</StrictMode> : app);
  mounted.push(() => services.queryClient.clear());
  return {
    services,
    go: to => act(async () => { await (typeof to === "number" ? probe.navigate!(to) : probe.navigate!(to)); }),
    location: () => probe.location!,
  };
}

/** Unmounts everything renderApp mounted; call from afterEach. */
export function unmountAll(): void {
  cleanup();
  for (const dispose of mounted.splice(0)) dispose();
}

/** Lets pending responses and React updates settle. */
export const settle = (ms = 20) => act(() => new Promise<void>(r => setTimeout(r, ms)));

/**
 * A clock for the report status polling that moves only when a test says so. Its timers run in
 * order as `advance` passes their time, each followed by a real pause, so that the request it
 * starts is answered and rendered before the next timer runs.
 */
export class ManualClock implements PollClock {
  #now = 1_800_000_000_000;
  #next = 1;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.#now;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.#next++;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  /** Timers waiting, and when they are due (ms from now). */
  get pending(): number[] {
    return [...this.#timers.values()].map(t => t.at - this.#now).sort((a, b) => a - b);
  }

  /**
   * Moves the time forward by `ms` without running any timer: they are late, as in a throttled
   * background tab, and run at the next `advance`.
   */
  async skip(ms: number): Promise<void> {
    this.#now += ms;
    await settle(5);
  }

  /** Moves the time forward by `ms`, running every timer due on the way. */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.#timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry;
      if (!due) break;
      this.#timers.delete(due[0]);
      this.#now = due[1].at;
      await act(async () => due[1].fn());
      await settle(5);
    }
    this.#now = end;
    await settle(5);
  }
}
