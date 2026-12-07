/**
 * LoreHub web app (docs/web-app.md). Read only; talks only to the LoreHub API under /api.
 * The routes are in App.tsx; the API client, identity registry and query client in queries.ts.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { BaseStyles, ThemeProvider } from "@primer/react";
import { AppRoutes } from "./App.tsx";
import { createServices, ServicesProvider } from "./queries.ts";
import "./index.css";

const services = createServices((input, init) => fetch(input, init));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider colorMode="light">
      <BaseStyles>
        <ServicesProvider services={services}>
          <BrowserRouter>
            <AppRoutes />
          </BrowserRouter>
        </ServicesProvider>
      </BaseStyles>
    </ThemeProvider>
  </StrictMode>,
);
