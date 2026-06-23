import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // M1 sources live one directory up; allow Next/Turbopack to compile them.
  experimental: {
    externalDir: true,
  },
  // The repo has a root lockfile (M1 CLI) and a web lockfile; pin the file
  // tracing root to the repo root so Next stops guessing and warning.
  outputFileTracingRoot: path.join(__dirname, ".."),
};

export default nextConfig;
