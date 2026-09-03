import type { NextConfig } from "next";
import { APP_BASE_PATH } from "./lib/app-config.ts";

const WEB_TRACE_EXCLUDES = [
  ".agents/**/*",
  ".env*",
  // Local SQLite caches, same category as .env*: developer machine state that
  // must never enter the image. MARKET_DB_PATH / STUDIO_DB_PATH default under
  // data/, so anyone who has run the app or a backfill script has these on
  // disk, and route traces pull them in (lib/market-db.ts resolves the default
  // path from a string literal). Production mounts these as a volume
  // (docs/deployment.md) and scripts/assert-standalone-clean.mjs hard-fails on
  // any *.db* in the artifact — without these excludes a local cache turns
  // every `npm test` red at the standalone guard.
  "*.db",
  "*.db-shm",
  "*.db-wal",
  "data/*.db",
  "data/*.db-shm",
  "data/*.db-wal",
  "deploy/**/*",
  "docs/**/*",
  "node_modules/.cache/**/*",
  "outputs/**/*",
  "scripts/**/*",
  "studio/**/*",
  "tests/**/*",
  "var/**/*",
  "work/**/*",
  "*.md",
  "*.tsbuildinfo",
  "Dockerfile*",
];

const nextConfig: NextConfig = {
  basePath: APP_BASE_PATH,
  output: "standalone",
  // The Studio media route opens files from a mounted runtime volume. Without
  // explicit exclusions, static file tracing treats that dynamic path as a
  // reason to copy unrelated local artifacts into the Web image.
  outputFileTracingExcludes: {
    "/*": WEB_TRACE_EXCLUDES,
    // Next's shared server trace has a separate synthetic key. Exclude only
    // build caches here; applying route-source globs to it can prune Next's
    // own transitive runtime files.
    "next-server": ["node_modules/.cache/**/*"],
  },
  outputFileTracingIncludes: {
    "/*": ["assets/apple-pki/*.cer"],
  },
  poweredByHeader: false,
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
