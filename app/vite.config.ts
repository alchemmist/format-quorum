import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Keep the framework cacheable across releases without pulling language
  // parsers into the initial chunk (they are loaded on editor selection).
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': 'http://localhost:3001',
      '/clang-format': 'http://localhost:3001',
      '/ruff.toml': 'http://localhost:3001',
    },
  },
})
