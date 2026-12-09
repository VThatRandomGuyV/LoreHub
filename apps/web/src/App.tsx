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
 *   /:server/:repo/revision/:rev         one revision and its changed paths
 *   /:server/:repo/collaborators         who can view it in LoreHub (its owners only; self-service S1)
 * `branch` on a pinned route is context only. Every repository route is wrapped in RepoGuard,
 * which replaces it with the identity conflict once one is recorded (F012).
 */
import { Link, Route, Routes } from "react-router";
import { Layout } from "./components/Layout.tsx";
import { RepoGuard } from "./components/RepoGuard.tsx";
import { BlobPage } from "./pages/Blob.tsx";
import { CollaboratorsPage } from "./pages/Collaborators.tsx";
import { FilesAtBranch, FilesAtRevision } from "./pages/Files.tsx";
import { HistoryAtBranch, HistoryPage } from "./pages/History.tsx";
import { Home } from "./pages/Home.tsx";
import { NewRepositoryPage } from "./pages/NewRepository.tsx";
import { RevisionPage } from "./pages/Revision.tsx";

function NotFound() {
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
          <Route path="tree/:rev" element={<FilesAtRevision />} />
          <Route path="blob/:rev" element={<BlobPage />} />
          <Route path="history" element={<HistoryAtBranch />} />
          <Route path="history/:rev" element={<HistoryPage />} />
          <Route path="revision/:rev" element={<RevisionPage />} />
          <Route path="collaborators" element={<CollaboratorsPage />} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Layout>
  );
}
