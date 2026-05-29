/** @type {import('next').NextConfig} */
const nextConfig = {
  // M1 sources live one directory up; allow Next/Turbopack to compile them.
  experimental: {
    externalDir: true,
  },
};

export default nextConfig;
