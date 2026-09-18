import { defineConfig } from "vite";

export default defineConfig({
	build: {
		target: "es2022",
		outDir: "dist",
		emptyOutDir: true,
		rollupOptions: {
			input: {
				main: "index.html",
				// Built separately so it lands at /sw.js with a stable name — a
				// service worker's scope is its own URL path.
				sw: "src/sw.ts",
			},
			output: {
				entryFileNames: (chunk) => (chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js"),
				chunkFileNames: "assets/[name]-[hash].js",
				assetFileNames: "assets/[name]-[hash][extname]",
			},
		},
	},
	server: {
		host: true,
		proxy: {
			"/ws": { target: "ws://127.0.0.1:8080", ws: true },
		},
	},
});
