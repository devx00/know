import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	server: {
		// The page talks to `/ws` and `/owner` on its own origin; in development that is the running
		// daemon, and without the second one Vite answers `/owner` with its own index.html.
		proxy: {
			"/ws": { target: "ws://127.0.0.1:7575", ws: true },
			"/owner": { target: "http://127.0.0.1:7575" },
		},
	},
});
