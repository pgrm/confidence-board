/// <reference types="vite/client" />

declare const __APP_VERSION__: string | undefined;

interface ImportMetaEnv {
  readonly VITE_PREVIEW_PR?: string;
  readonly VITE_PREVIEW_SHA?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
