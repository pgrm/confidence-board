/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PREVIEW_PR?: string;
  readonly VITE_PREVIEW_SHA?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
