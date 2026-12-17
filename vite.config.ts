import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import {encodeBuffer} from './src/http-encoding.ts';
export default defineConfig({
  define: {
    __COHAVERO_UI_BUILD__: JSON.stringify(process.env.AW_UI_BUILD_ID || 'source preview'),
  },
  plugins: [react(),{
    name:'workspace-precompressed-assets',
    generateBundle: {order:'post', async handler(_options,bundle) {
      await Promise.all(Object.entries(bundle).filter(([name])=>/\.(?:js|css|svg)$/.test(name)).map(async([name,item])=>{
        const source=item.type==='chunk'?item.code:item.source;
        const bytes=typeof source==='string'?Buffer.from(source):Buffer.from(source);
        if(bytes.length<=1024)return;
        const [br,gz]=await Promise.all([encodeBuffer(bytes,'br'),encodeBuffer(bytes,'gzip')]);
        this.emitFile({type:'asset',fileName:name+'.br',source:br});
        this.emitFile({type:'asset',fileName:name+'.gz',source:gz});
      }));
    }},
  }],
  build: {
    outDir: process.env.AW_BUILD_DIR || "dist",
    emptyOutDir: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (/[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)) return "vendor-react";
          if (/[\\/]node_modules[\\/](?:react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities|ccount|escape-string-regexp|markdown-table|longest-streak|zwitch|bail|trough|is-plain-obj|devlop|trim-lines|estree-|html-url-attributes)/.test(id)) {
            return "vendor-markdown";
          }
        },
      },
    },
  },
  server: { host: "127.0.0.1" },
});
