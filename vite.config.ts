import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  base: '/dca-wizard/',
  server: {
    // Dry-run server (npm run dry-run-server). In dev the wizard reaches it on its
    // own origin through this proxy; builds use VITE_DRY_RUN_URL instead.
    proxy: {
      '/dry-run': { target: 'http://localhost:8210', ws: true },
      '/healthz': { target: 'http://localhost:8210' },
    },
  },
})
