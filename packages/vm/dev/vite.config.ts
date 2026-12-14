// Vite's dev server for packages/vm/dev/vm-dev.html (`bun run vm:dev`): the VM test page, plus a dev-only middleware that serves
// what the real server serves under /ext/learn/ (packages/server/src/page.ts) through the same vmHandler (packages/vm/src/server.ts): the Alpine
// image at VM_DISTRO_PATH and the package mirror proxy at VM_APK_PATH (no token in dev). Not part of the production
// build. The page is cross-origin isolated (COOP same-origin, COEP credentialless, as vmPageHeaders in packages/vm/src/server.ts), which unkernel's SMP kernel and so the "k3s" feature need.

import { defineWebConfig } from "@get-ouroboros/ouroboros-web/vite-config";
import type { Plugin } from "vite";

const vmRoutes = (): Plugin => ({
	name: "metalearn-vm-routes",
	configureServer(server) {
		// Loaded on the first request, so the config itself stays light.
		let handler: Promise<ReturnType<typeof import("../src/server.ts").vmHandler>> | undefined;
		server.middlewares.use((req, res, next) => {
			void (async () => {
				try {
					handler ??= import("../src/server.ts").then((m) => m.vmHandler());
					const url = new URL(req.url ?? "/", "http://localhost");
					const headers = new Headers();
					for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
					const response = await (await handler)(new Request(url, { method: req.method, headers }), url);
					if (!response) return next();
					res.statusCode = response.status;
					for (const [k, v] of response.headers) res.setHeader(k, v);
					if (!response.body) return res.end();
					for await (const chunk of response.body) if (!res.write(chunk)) await new Promise((r) => res.once("drain", r));
					res.end();
				} catch (e) {
					res.statusCode = 503;
					res.end(`vm route failed: ${(e as Error).message}`);
				}
			})();
		});
	},
});

const base = defineWebConfig({ root: import.meta.dirname });
const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" };
export default { ...base, server: { ...base.server, headers: { ...base.server?.headers, ...isolation } }, plugins: [...(base.plugins ?? []), vmRoutes()] };
