import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	server: {
		// The page talks to `/ws` on its own origin; in development that is the running daemon.
		proxy: { "/ws": { target: "ws://127.0.0.1:7575", ws: true } },
	},
});
