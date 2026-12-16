// Serves metalearn's MCP tools to agy. agy reaches a host's tools only through MCP servers of transport `http`, so the
// tutor's learn/plan servers (the ones the Claude backend gets in-process) are also served over HTTP, on the host's
// own server, and handed to the agy backend as `mcpServers`.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { McpServer } from "@get-ouroboros/ouroboros-acp";

/** Path prefix under which the bridge serves: a public route of the "learn" extension, since the secret is the credential. */
export const AGY_MCP_PATH = "/ext/learn/mcp/";

interface Entry {
	secret: string;
	make: () => McpSdkServerConfigWithInstance[];
}

/** The bridge key of a session's tutor backend, or of its side chat's. */
export const agyKey = (sessionId: string, side: boolean): string => `${sessionId}:${side ? "side" : "tutor"}`;

const same = (a: string, b: string) => {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
};

const notFound = () => new Response("Not found", { status: 404 });

/** Turns the SDK MCP servers built for a backend into HTTP MCP endpoints. Each backend has a `key` and a random secret
 *  in its URLs: the secret is the capability (the servers act for that session), so only the agent that was handed the
 *  URLs can call them. */
export class AgyToolBridge {
	private base?: string;
	private readonly entries = new Map<string, Entry>();

	/** Base the URLs start with, e.g. `http://127.0.0.1:4318` (no trailing slash). Set once the server listens;
	 *  may be set again (restart/port fallback). */
	setBase(base: string): void {
		this.base = base.replace(/\/+$/, "");
	}

	/** ACP McpServer entries (type "http") for the servers `make` builds, one per server name, at
	 *  `${base}${AGY_MCP_PATH}<secret>/<server name>`. The secret is random and stable per `key` (calling again with the
	 *  same key keeps the secret and replaces `make`). Throws if no base is set. */
	servers(key: string, make: () => McpSdkServerConfigWithInstance[]): McpServer[] {
		if (this.base === undefined) throw new Error("The agy tool bridge has no base URL yet: the server is not listening.");
		const secret = this.entries.get(key)?.secret ?? randomBytes(24).toString("base64url");
		this.entries.set(key, { secret, make });
		return make().map((s) => ({ type: "http" as const, name: s.name, url: `${this.base}${AGY_MCP_PATH}${secret}/${encodeURIComponent(s.name)}`, headers: [] }));
	}

	/** Forgets `key`: its URLs answer 404 from now on. */
	remove(key: string): void {
		this.entries.delete(key);
	}

	/** Serves `${AGY_MCP_PATH}<secret>/<name>` (`url.pathname`, token prefix already stripped); undefined for any other
	 *  path, 404 for an unknown secret or name. */
	async handle(req: Request, url: URL): Promise<Response | undefined> {
		if (!url.pathname.startsWith(AGY_MCP_PATH)) return undefined;
		const [secret, rawName, ...rest] = url.pathname.slice(AGY_MCP_PATH.length).split("/");
		if (!secret || !rawName || rest.length) return notFound();
		let name: string;
		try {
			name = decodeURIComponent(rawName);
		} catch {
			return notFound();
		}
		// Every entry is compared, so the time does not tell which secret matched.
		let found: Entry | undefined;
		for (const e of this.entries.values()) if (same(e.secret, secret)) found = e;
		const config = found?.make().find((s) => s.name === name);
		if (!config) return notFound();
		// One MCP server instance serves one connection, and `make` built this one for this request alone.
		const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		try {
			await config.instance.connect(transport as never);
			return await transport.handleRequest(req);
		} finally {
			await config.instance.close().catch(() => {});
			await transport.close().catch(() => {});
		}
	}
}
