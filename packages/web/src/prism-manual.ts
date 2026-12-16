// Prism reads `window.Prism.manual` while its core script evaluates: unless it is set by then, Prism highlights every
// `language-*` code block on the page on DOMContentLoaded and installs a worker message handler. ES imports are hoisted,
// so the flags live in this module, which highlight.ts imports before `prismjs`. We only call `Prism.tokenize`.
// Bun may evaluate the CommonJS Prism before this module; its core then already replaced the global, which must not be
// overwritten with the bare flags (the language components look Prism up there). Without a `window` it has no page to touch.
const scope = globalThis as { Prism?: unknown };
scope.Prism ??= { manual: true, disableWorkerMessageHandler: true };
