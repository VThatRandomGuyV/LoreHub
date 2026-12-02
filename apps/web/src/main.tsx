/**
 * LoreHub web app (docs/web-app.md). Read only; talks only to the LoreHub API under /api.
 *
 * Routes (docs/design/repository-browser.md, section 6):
 *   /                                    servers and repositories
 *   /:server/:repo?branch=&path=         files of a branch, resolved to a hash once per page load
 *   /:server/:repo/tree/:rev?path=       files pinned to a revision (added in step 4 so folder links stay pinned)
 *   /:server/:repo/blob/:rev?path=       one file
 *   /:server/:repo/history/:rev?cursor=  history from a revision
 *   /:server/:repo/revision/:rev         one revision and its changed paths
 * `branch` on a pinned route is context only.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes } from "react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { Layout } from "./components/Layout.tsx";
import { BlobPage } from "./pages/Blob.tsx";
import { FilesAtBranch, FilesAtRevision } from "./pages/Files.tsx";
import { HistoryPage } from "./pages/History.tsx";
import { Home } from "./pages/Home.tsx";
import { RevisionPage } from "./pages/Revision.tsx";
import { createQueryClient } from "./queries.ts";
import "./index.css";

function NotFound() {
  return (
    <div className="text-sm">
      <p className="font-medium">No such page.</p>
      <Link to="/" className="text-blue-700 hover:underline">Back to the repository list</Link>
    </div>
  );
}

const queryClient = createQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Layout>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/:server/:repo" element={<FilesAtBranch />} />
            <Route path="/:server/:repo/tree/:rev" element={<FilesAtRevision />} />
            <Route path="/:server/:repo/blob/:rev" element={<BlobPage />} />
            <Route path="/:server/:repo/history/:rev" element={<HistoryPage />} />
            <Route path="/:server/:repo/revision/:rev" element={<RevisionPage />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Layout>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
