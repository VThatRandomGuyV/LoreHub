/**
 * The app's routes inside the page frame. main.tsx mounts them under a BrowserRouter;
 * component tests (test/ui) mount the same routes under a memory router.
 *
 * Routes (docs/design/repository-browser.md, section 6):
 *   /                                    servers and repositories
 *   /new?server=                         create a repository (self-service S2; servers where the person may create)
 *   /:server/:repo?branch=&path=         files of a branch, resolved (/resolve) to its current head on every visit
 *   /:server/:repo/tree/:rev?path=       files pinned to a revision (added in step 4 so folder links stay pinned)
 *   /:server/:repo/blob/:rev?path=       one file
 *   /:server/:repo/history?branch=       commits of a branch, resolved (/resolve) to its current head on every visit
 *   /:server/:repo/history/:rev?cursor=  history from a revision
 *   /:server/:repo/file-history/:rev?path=&from=&at=   the revisions that changed one file (W6)
 *   /:server/:repo/revision/:rev?file=   one revision and its changed paths
 *   /:server/:repo/revision/:rev/graph?entry=&path=&graph=   Blueprint graph views of one report entry (Stage 3; loaded on first use)
 *   /:server/:repo/builds?before=        game builds: each target's last successful one, and all of them
 *   /:server/:repo/collaborators         who can view it in LoreHub (its owners only; self-service S1)
 * `branch` on a pinned route is context only. `:rev` is a full revision id; one shortened to 12 or
 * more characters is looked up and replaced by the full one (FullRevision, #83). Every repository route is
 * wrapped in RepoGuard, which replaces it with the identity conflict once one is recorded (F012).
 */
import { Component, lazy, Suspense, type ReactNode } from "react";
import { Link, Route, Routes } from "react-router";
import { FullRevision } from "./components/FullRevision.tsx";
import { Layout, useTitle } from "./components/Layout.tsx";
import { RepoGuard } from "./components/RepoGuard.tsx";
import { Loading } from "./components/States.tsx";
import { BlobPage } from "./pages/Blob.tsx";
import { FileHistoryPage } from "./pages/FileHistory.tsx";
import { BuildsPage } from "./pages/Builds.tsx";
import { CollaboratorsPage } from "./pages/Collaborators.tsx";
import { FilesAtBranch, FilesAtRevision } from "./pages/Files.tsx";
import { HistoryAtBranch, HistoryPage } from "./pages/History.tsx";
import { Home } from "./pages/Home.tsx";
import { NewRepositoryPage } from "./pages/NewRepository.tsx";
import { RevisionPage } from "./pages/Revision.tsx";

/** The graph page and its renderer are separate chunks, fetched only when a graph is opened. */
const GraphPage = lazy(() => import("./pages/Graph.tsx"));

/** If the graph page's chunk can't be loaded, say so; the revision page and its change list are unaffected. */
class ChunkBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <p role="alert" className="rounded-md border border-del/40 bg-del-bg px-4 py-3 text-sm">
        The graph viewer could not be loaded. The file's changes are listed on the revision page; reload to try again.
      </p>
    );
  }
}

function NotFound() {
  useTitle("No such page");
  return (
    <div className="text-sm">
      <p className="font-medium">No such page.</p>
      <Link to="/" className="text-blue-700 hover:underline">Back to the repository list</Link>
    </div>
  );
}

export function AppRoutes() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/new" element={<NewRepositoryPage />} />
        <Route path="/:server/:repo" element={<RepoGuard />}>
          <Route index element={<FilesAtBranch />} />
          <Route path="history" element={<HistoryAtBranch />} />
          <Route element={<FullRevision />}>
            <Route path="tree/:rev" element={<FilesAtRevision />} />
            <Route path="blob/:rev" element={<BlobPage />} />
            <Route path="history/:rev" element={<HistoryPage />} />
            <Route path="file-history/:rev" element={<FileHistoryPage />} />
            <Route path="revision/:rev" element={<RevisionPage />} />
            <Route path="revision/:rev/graph" element={<ChunkBoundary><Suspense fallback={<Loading label="Loading the graph viewer…" />}><GraphPage /></Suspense></ChunkBoundary>} />
          </Route>
          <Route path="builds" element={<BuildsPage />} />
          <Route path="collaborators" element={<CollaboratorsPage />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Layout>
  );
}
