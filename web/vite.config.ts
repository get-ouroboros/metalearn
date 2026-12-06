import { defineWebConfig } from "@get-ouroboros/ouroboros-web/vite-config";

// The page: upstream's (@get-ouroboros/ouroboros-web, compiled here from its TypeScript and CSS module sources) plus the
// Workspaces and Workspace panels and the chat widgets, built with upstream's settings into web/dist, which src/ hands the server as webDir.
export default defineWebConfig({ root: import.meta.dirname });
