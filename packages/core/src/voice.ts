// Voice calls, the server's side: where the learner's ElevenLabs API key is kept, the few ElevenLabs requests a call
// needs (a single-use token for the page's transcription socket, the account's voices, speech), which chats are in a
// call, and the note that tells the tutor about it. The key stays on the server and is never logged or put in an error.

import { type Backend, turnOk } from "@get-ouroboros/ouroboros-protocol";
import { CALL_EXPIRES_MS, type VoiceInfo } from "@get-ouroboros/metalearn-protocol";
import { APP_NAME } from "./defaults.ts";
import { VOICE_CALL_ENDED_NOTE, VOICE_CALL_NOTE, VOICE_CALL_REMINDER } from "./prompts.ts";
import { withMembers } from "./redact.ts";

// --- the key ---

export interface VoiceKeyStore {
	/** The host provides the key: `set` and `delete` refuse. */
	readonly managed?: boolean;
	/** The saved key; undefined when there is none, or it could not be read. */
	get(): Promise<string | undefined>;
	/** Keeps `key`. False when there is no secure storage, so it is only kept until the process ends. */
	set(key: string): Promise<boolean>;
	/** Forgets the key; throws a sentence when a saved one could not be removed. */
	delete(): Promise<void>;
}

/** The name the key is stored under in the OS's secure storage. */
export const VOICE_KEY_SECRET = { service: APP_NAME, name: "elevenlabs-api-key" };

/** The key in the OS's secure storage (Bun.secrets: the macOS Keychain, libsecret, Windows Credential Manager), never in
 *  a file. It is read once and then kept in memory, so the OS asks for access at most once. */
export function secretsKeyStore(secrets?: Pick<typeof Bun.secrets, "get" | "set" | "delete">): VoiceKeyStore {
	const store = () => secrets ?? Bun.secrets;
	// undefined: not read yet. null: there is none.
	let cached: string | null | undefined;
	let reading: Promise<string | undefined> | undefined;
	// The key in memory could not be saved.
	let memoryOnly = false;
	// Counts set and delete, so a read that was under way doesn't overwrite what they did.
	let changes = 0;
	return {
		get() {
			if (cached !== undefined) return Promise.resolve(cached ?? undefined);
			const before = changes;
			return (reading ??= (async () => {
				try {
					const found = await store().get(VOICE_KEY_SECRET);
					if (changes === before) cached = found || null;
				} catch {
					// Denied or no secure storage: not configured for now, and asked again next time.
				}
				reading = undefined;
				return cached ?? undefined;
			})());
		},
		async set(key) {
			changes++;
			cached = key;
			try {
				await store().set({ ...VOICE_KEY_SECRET, value: key });
				memoryOnly = false;
			} catch {
				memoryOnly = true;
			}
			return !memoryOnly;
		},
		async delete() {
			changes++;
			try {
				await store().delete(VOICE_KEY_SECRET);
				cached = null;
			} catch {
				// A key that only ever lived in memory is gone with it. Otherwise it may still be saved: say so.
				cached = memoryOnly ? null : undefined;
				if (!memoryOnly) throw new Error("The API key could not be removed from this computer's secure storage.");
			}
			memoryOnly = false;
		},
	};
}

const refuseChange = () => Promise.reject(new Error("The ElevenLabs API key is provided by the host and can't be changed here."));

/** A key the host provides (startMetalearn's `voice: { apiKey }`): the page can't change it. */
export function fixedKeyStore(apiKey: string): VoiceKeyStore {
	return { managed: true, get: () => Promise.resolve(apiKey), set: refuseChange, delete: refuseChange };
}

// --- ElevenLabs ---

export const ELEVENLABS_URL = "https://api.elevenlabs.io";
/** The voice used when the page names none ("George", one of ElevenLabs' default voices). */
export const DEFAULT_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";
export const SPEECH_MODEL = "eleven_flash_v2_5";

/** Whether `id` can be a voice id (it goes into the request's path). */
export const isVoiceId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9]{1,64}$/.test(id);

/** A failed ElevenLabs request, as a sentence for the learner. `status`: the HTTP status to answer the page with. */
export class VoiceError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** ElevenLabs refused the key: invalid, or without the access the request needs. */
		readonly refused = false,
	) {
		super(message);
		this.name = "VoiceError";
	}
}

export interface ElevenLabsClient {
	/** A single-use token for the realtime transcription socket. */
	token(key: string): Promise<string>;
	voices(key: string): Promise<VoiceInfo[]>;
	/** MP3 audio of `text`, streamed. Aborting `signal` cancels the request. */
	speech(key: string, request: { text: string; voiceId?: string }, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
}

export interface ElevenLabsOptions {
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	/** How long to wait for an answer (speech: for it to start). Default 20 s. */
	timeoutMs?: number;
	/** The longest a speech stream may take in all. Default 2 minutes. */
	speechTimeoutMs?: number;
}

const BAD_KEY = "ElevenLabs rejected the API key. Check that it is valid and has Speech to Text and Text to Speech access.";
const TOO_SLOW = "ElevenLabs took too long to answer. Try again.";
const UNREACHABLE = "Could not reach ElevenLabs. Check your internet connection.";
const UNEXPECTED = "ElevenLabs sent an answer that could not be read. Try again.";

/** What a refused request means. The body is only read for its error code and never passed on. */
async function failure(res: Response): Promise<VoiceError> {
	let code = "";
	try {
		const detail = ((await res.json()) as { detail?: { status?: unknown; code?: unknown } })?.detail;
		code = `${String(detail?.status ?? "")} ${String(detail?.code ?? "")}`;
	} catch {
		// No JSON body: the status says enough.
	}
	if (res.status === 402 || code.includes("quota")) return new VoiceError("Your ElevenLabs account has no quota left for this. Check your plan on elevenlabs.io.", 429);
	if (res.status === 401 || res.status === 403) return new VoiceError(BAD_KEY, 502, true);
	if (res.status === 429) return new VoiceError("ElevenLabs is getting too many requests from this account. Wait a moment and try again.", 429);
	return new VoiceError(`ElevenLabs could not do this (HTTP ${res.status}). Try again.`, 502);
}

/** A request that got no answer. */
const unanswered = (e: unknown) => ((e as Error)?.name === "TimeoutError" ? new VoiceError(TOO_SLOW, 504) : new VoiceError(UNREACHABLE, 502));

async function answerJson(res: Response): Promise<Record<string, unknown>> {
	try {
		return ((await res.json()) ?? {}) as Record<string, unknown>;
	} catch {
		throw new VoiceError(UNEXPECTED, 502);
	}
}

export function elevenLabsClient(opts: ElevenLabsOptions = {}): ElevenLabsClient {
	const timeoutMs = opts.timeoutMs ?? 20_000;
	const speechTimeoutMs = opts.speechTimeoutMs ?? 120_000;
	const request = async (path: string, key: string, init: RequestInit): Promise<Response> => {
		let res: Response;
		try {
			res = await (opts.fetch ?? fetch)(`${ELEVENLABS_URL}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), "xi-api-key": key }, redirect: "error" });
		} catch (e) {
			// Never the thrown message: it could quote the request.
			throw unanswered(e);
		}
		if (!res.ok) throw await failure(res);
		return res;
	};
	return {
		async token(key) {
			const { token } = await answerJson(await request("/v1/single-use-token/realtime_scribe", key, { method: "POST", signal: AbortSignal.timeout(timeoutMs) }));
			if (typeof token !== "string" || !token) throw new VoiceError(UNEXPECTED, 502);
			return token;
		},
		async voices(key) {
			const { voices } = await answerJson(await request("/v2/voices?page_size=100", key, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }));
			if (!Array.isArray(voices)) throw new VoiceError(UNEXPECTED, 502);
			return (voices as ({ voice_id?: unknown; name?: unknown } | null)[]).flatMap((v) => (isVoiceId(v?.voice_id) && typeof v.name === "string" ? [{ id: v.voice_id, name: v.name }] : []));
		},
		async speech(key, { text, voiceId = DEFAULT_VOICE_ID }, signal) {
			if (!isVoiceId(voiceId)) throw new VoiceError("That is not a voice id.", 400);
			// The short timeout is for the answer to start; the long one bounds the whole stream.
			const slow = new AbortController();
			const timer = setTimeout(() => slow.abort(new DOMException("timed out", "TimeoutError")), timeoutMs);
			try {
				const res = await request(`/v1/text-to-speech/${voiceId}/stream?output_format=mp3_44100_128`, key, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ text, model_id: SPEECH_MODEL, apply_text_normalization: "on" }),
					signal: AbortSignal.any([slow.signal, AbortSignal.timeout(speechTimeoutMs), ...(signal ? [signal] : [])]),
				});
				if (!res.body) throw new VoiceError(UNEXPECTED, 502);
				return res.body;
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

// --- calls ---

/** The chats in a voice call, by session id. A call not renewed for CALL_EXPIRES_MS has ended (a closed page). */
export class CallRegistry {
	private readonly expires = new Map<string, number>();
	constructor(private readonly now: () => number = Date.now) {}

	/** Starts the call, or renews one that is on. */
	start(sessionId: string): void {
		for (const [id, at] of this.expires) if (at <= this.now()) this.expires.delete(id);
		this.expires.set(sessionId, this.now() + CALL_EXPIRES_MS);
	}

	/** False when there is no call to renew. */
	renew(sessionId: string): boolean {
		if (!this.active(sessionId)) return false;
		this.start(sessionId);
		return true;
	}

	end(sessionId: string): void {
		this.expires.delete(sessionId);
	}

	active(sessionId: string): boolean {
		return (this.expires.get(sessionId) ?? 0) > this.now();
	}
}

/** The backend (a workspace tutor's) that puts a note in front of a turn during a voice call of its session: the full one
 *  until a turn of the call completed, then a one-line reminder; after the call, one note that it is over. A cancelled or
 *  failed turn may not have reached the conversation, so its note is sent again. Call `onSessionId` from the backend's
 *  own onSessionId option, as for noteExerciseSettings: a conversation started afresh has been told nothing. */
export function noteVoiceCall(calls: Pick<CallRegistry, "active">, sessionId: string) {
	// The conversation has been told it is in a call.
	let told = false;
	return {
		onSessionId(id: string | undefined) {
			if (id === undefined) told = false;
		},
		wrap<B extends Backend>(backend: B): B {
			const send: Backend["send"] = async (prompt, onEvent, images) => {
				const inCall = calls.active(sessionId);
				const note = inCall ? (told ? VOICE_CALL_REMINDER : VOICE_CALL_NOTE) : told ? VOICE_CALL_ENDED_NOTE : undefined;
				const result = await backend.send(note ? `${note}\n\n${prompt}` : prompt, onEvent, images);
				if (turnOk(result.stopReason)) told = inCall;
				return result;
			};
			return withMembers(backend, { send });
		},
	};
}
