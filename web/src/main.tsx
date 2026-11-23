import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { Connection } from "./connection.ts";
import { followDaemon } from "./data.ts";
import { KnowdContext } from "./knowd.tsx";
import { LiveFeed } from "./live.ts";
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

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");
createRoot(root).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<KnowdContext value={knowd}>
				<App />
			</KnowdContext>
		</QueryClientProvider>
	</StrictMode>,
);
