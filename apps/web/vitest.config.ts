// Component tests of the web app (docs/web-app.md, Tests): the real routes and pages, rendered
// with React Testing Library in jsdom, over a fake LoreHub API (test/ui/fake-api.ts). No server,
// no browser. The lib tests in test/*.test.ts stay on node --test (npm run test:node).
//   npm run test:web
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["test/ui/**/*.test.tsx"],
    restoreMocks: true,
    testTimeout: 10_000,
    // Primer's JS imports its CSS files, which Node can't load: let Vite process the package.
    server: { deps: { inline: [/@primer\/react/] } },
  },
});
