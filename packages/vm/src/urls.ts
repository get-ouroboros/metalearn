// The URLs the browser VM asks for (distroUrl, apkRouteBase, registryRouteBase; used by packages/vm/src/web/vm.ts and
// scripts/vm-k3s-check.ts). The server side of these routes is packages/vm/src/server.ts (proxyApk, proxyRegistry).

import { VM_APK_PATH, VM_DISTRO_PATH, VM_REGISTRY_PATH } from "@get-ouroboros/metalearn-protocol";

/** The URL of the Alpine image to boot from: the token (when the page has one) goes in the query. */
export function distroUrl(origin: string, token: string | null | undefined): string {
	return `${origin}${VM_DISTRO_PATH}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}

/** The route base unkernel's `fetchRoutes` sends the guest's package requests to. unkernel builds each request URL by
 *  plain string concatenation (`route.replace(/\/+$/, "") + req.path`), so the token can't go in a query after the path:
 *  it goes in a path prefix, `/t/<token>/ext/learn/vm/apk`, which the server accepts for extension routes (and strips
 *  before the route sees the URL), and the guest's path follows as real path segments. Without a token (multi-user: the
 *  cookie authenticates) there is no prefix. */
export function apkRouteBase(origin: string, token: string | null | undefined): string {
	return routeBase(origin, VM_APK_PATH, token);
}

/** The route base for the "k3s" feature's container registry requests (VM_REGISTRY_PATH), in the same format as
 *  apkRouteBase: the guest's `/v2/...` path (and any `?query` containerd adds to it) follows it. */
export function registryRouteBase(origin: string, token: string | null | undefined): string {
	return routeBase(origin, VM_REGISTRY_PATH, token);
}

function routeBase(origin: string, path: string, token: string | null | undefined): string {
	return `${origin}${token ? `/t/${encodeURIComponent(token)}` : ""}${path}`;
}
