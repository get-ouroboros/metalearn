/** A file name without path parts, leading dots or control characters; "" when nothing is left. */
export function cleanFileName(name: string): string {
	// eslint-disable-next-line no-control-regex
	return (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f:*?"<>|]/g, "").trim().replace(/^\.+/, "").trim();
}

/** Turns a file name into a safe one for references/. */
export function sanitizeFileName(name: string): string {
	return cleanFileName(name).slice(0, 120) || "file";
}
