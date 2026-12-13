// The URLs of the browser VM's routes, both halves: what the page asks for (distroUrl, apkRouteBase in web/vm.ts) and how
// the server reads a package request back (apkPathOf in src/vm-host.ts). Pure, so the page and the server share them.

import { VM_APK_PATH, VM_DISTRO_PATH } from "./types.ts";

/** The URL of the Alpine image to boot from: the token (when the page has one) goes in the query. */
export function distroUrl(origin: string, token: string | null | undefined): string {
	return `${origin}${VM_DISTRO_PATH}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
}

/** The route base unkernel's `fetchRoutes` sends the guest's package requests to. unkernel builds each request URL by
 *  plain string concatenation (`route.replace(/\/+$/, "") + req.path`), so a token can't go in a query after the path:
 *  the base ends in `path=` instead, and the guest's path lands as the raw value of the last `path` parameter, after the
 *  token (the server reads it back with apkPathOf). Without a token (multi-user: the cookie authenticates) there is
 *  none in the query. */
export function apkRouteBase(origin: string, token: string | null | undefined): string {
	return `${origin}${VM_APK_PATH}?${token ? `token=${encodeURIComponent(token)}&` : ""}path=`;
}

/** The package path a request to VM_APK_PATH asks for: the value of the last `path=` parameter of the RAW query, not
 *  URL-decoded (URLSearchParams would turn the `+` of names like libstdc++ into a space). undefined when there is none.
 *  See apkRouteBase for why the path travels this way. */
export function apkPathOf(search: string): string | undefined {
	const segment = search.replace(/^\?/, "").split("&").filter((s) => s.startsWith("path=")).pop();
	return segment?.slice("path=".length);
}
