import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // `pnpm demo` builds into its own directory so it never clobbers (or is
  // clobbered by) a developer's regular `.next` output.
  distDir: process.env.CAREBRIDGE_DEMO_DIST_DIR || ".next",
  transpilePackages: [
    "@carebridge/shared-types",
    "@carebridge/shared-types",
    "@carebridge/api-gateway",
    "@carebridge/auth",
    "@carebridge/patient-records",
    "@carebridge/clinical-data",
    "@carebridge/clinical-notes",
    "@carebridge/ai-oversight",
    "@carebridge/db-schema",
  ],
  // Issue #284: PHI pages embed patient UUIDs in the URL path
  // (e.g. /patients/[id]). Without a strict Referrer-Policy, those
  // identifiers leak to any third-party origin contacted from the page
  // via the outbound Referer header. The clinician portal exclusively
  // serves PHI, so we apply "no-referrer" globally.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Referrer-Policy",
            value: "no-referrer",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
