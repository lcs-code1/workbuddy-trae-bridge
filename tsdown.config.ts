import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    'mcp-server': 'src/mcp-server.ts',
    'proxy-server': 'src/proxy-server.ts',
    smoke: 'src/smoke.ts',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: true,
})
