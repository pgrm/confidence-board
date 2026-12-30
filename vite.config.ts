import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const pkg = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

const PREVIEW_PR_RE = /^[1-9]\d*$/;
const rawPreviewPr = process.env.VITE_PREVIEW_PR?.trim() ?? '';
const previewPr = PREVIEW_PR_RE.test(rawPreviewPr) ? rawPreviewPr : null;

function previewTitlePlugin(prNumber: string): Plugin {
  return {
    name: 'preview-title',
    transformIndexHtml(html) {
      return html.replace(/<title>.*?<\/title>/, `<title>PR #${prNumber} · Confidence Board</title>`);
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 7) || pkg.version),
  },
  plugins: [
    react(),
    ...(previewPr
      ? [previewTitlePlugin(previewPr)]
      : [
          VitePWA({
            registerType: 'autoUpdate',
            manifest: {
              name: 'Confidence Board',
              short_name: 'Confidence',
              description: 'Offline-first P2P & QR companion for science confidence tabletop games.',
              theme_color: '#0b1220',
              background_color: '#0b1220',
              display: 'standalone',
              orientation: 'portrait',
              start_url: './',
              scope: './',
              icons: [
                {
                  src: 'pwa-192x192.png',
                  sizes: '192x192',
                  type: 'image/png',
                  purpose: 'any',
                },
                {
                  src: 'pwa-512x512.png',
                  sizes: '512x512',
                  type: 'image/png',
                  purpose: 'any',
                },
                {
                  src: 'pwa-maskable-512x512.png',
                  sizes: '512x512',
                  type: 'image/png',
                  purpose: 'maskable',
                },
              ],
            },
            workbox: {
              globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
              navigateFallbackDenylist: [/^\/(?:[^/]+\/)?pr-preview(?:[/?]|$)/],
              cleanupOutdatedCaches: true,
              clientsClaim: true,
              skipWaiting: true,
            },
            includeManifestIcons: false,
          }),
        ]),
  ],
});
