import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    // SPA now owns routing:
    // - /      -> Landing
    // - /app   -> VECTRON UI
    // So Vite should be served from root in both dev + prod.
    base: '/',
    plugins: [react()],
    // ES-format workers so dynamic import() (tree-sitter WASM) works in the build.
    worker: {
        format: 'es',
    },
    // Browser workers have no Node `process`. Babel reads these env flags at load time.
    define: {
        'process.env.BABEL_TYPES_8_BREAKING': 'false',
        'process.env.BABEL_8_BREAKING': 'false',
        'process.env.DEBUG': 'undefined',
        'process.env.FORCE_COLOR': 'undefined',
    },
    server: {
        proxy: {
            '/health': {
                target: 'http://localhost:3001',
                changeOrigin: true,
            },
            '/api': {
                target: 'http://localhost:3001',
                changeOrigin: true,
            },
        },
    },
});
