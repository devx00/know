import { ColorSchemeScript, MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import "@mantine/spotlight/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { Boundary } from "./boundary.tsx";
import { Connection } from "./connection.ts";
import { followDaemon } from "./data.ts";
import { KnowdContext } from "./knowd.tsx";
import { LiveFeed } from "./live.ts";
import { theme } from "./theme.ts";
// After Mantine's, so that what is still hand-written wins where the two meet.
import "./styles.css";

const connection = new Connection();
const live = new LiveFeed();
const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			// A failed request is either the daemon's considered answer or a lost connection, and the
			// reconnect refetches. `always`: the daemon is local, whatever the browser thinks of the network.
			retry: false,
			networkMode: "always",
			staleTime: 5_000,
		},
		mutations: { networkMode: "always" },
	},
});
followDaemon(connection, live, queryClient);
const knowd = { connection, live };

/** In place of the whole page when a render failed outside the boundaries around the texts. */
function Lost() {
	return (
		<div className="scroll">
			<p className="problem">This page could not be shown. Reloading may bring it back; what failed is in the browser's console.</p>
			<button type="button" onClick={() => window.location.reload()}>
				Reload
			</button>
		</div>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");
createRoot(root).render(
	<StrictMode>
		{/* Without this a render that throws anywhere leaves an empty window, and a reload finds the same text again. */}
		<Boundary fallback={<Lost />}>
		{/* `auto` follows the system; the script writes the scheme before the first paint, so it does not flash. */}
		<ColorSchemeScript defaultColorScheme="auto" />
		<MantineProvider theme={theme} defaultColorScheme="auto">
			<QueryClientProvider client={queryClient}>
				<KnowdContext value={knowd}>
					<App />
				</KnowdContext>
			</QueryClientProvider>
		</MantineProvider>
		</Boundary>
	</StrictMode>,
);
