// Vite: the URL of a file emitted on its own, never inlined into the script as a data: URL.
declare module "*?url&no-inline" {
	const url: string;
	export default url;
}
