/** Compiled only by the offline updater integration test, never by the release workflow. */
const origin = new URL(process.env.KNOW_TEST_RELEASE_SERVER ?? "");
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port ||
	origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
	throw new Error("The updater fixture requires a loopback release server.");
}

const nativeFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.protocol !== "https:" || url.username || url.password || url.port ||
			!["github.com", "api.github.com", "release-assets.githubusercontent.com"].includes(url.hostname)) {
			throw new Error(`Unexpected fixture request: ${url}`);
		}
		return nativeFetch(new URL(`/${url.hostname}${url.pathname}${url.search}`, origin), init);
	},
	{ preconnect: nativeFetch.preconnect },
);
await import("../../src/main.ts");

export {};
