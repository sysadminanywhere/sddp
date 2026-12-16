import {defineConfig} from 'vite';

export default defineConfig({
  define: {'process.env.NODE_ENV': JSON.stringify('production')},
  // Keep the Markdown hard-break marker inside an escaped string.
  esbuild: {supported: {'template-literal': false}},
  build: {
    emptyOutDir: false,
    outDir: '../src/main/resources/static/spec-editor',
    lib: {entry:'src/spec-editor.js', formats:['iife'], name:'SpecEditor', fileName:()=> 'editor.js'}
  }
});
