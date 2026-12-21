import type { NextConfig } from "next";

// Next.js needs 'unsafe-eval' only for development tooling (React Refresh); production doesn't
const isDev = process.env.NODE_ENV !== "production";

// The Supabase project the browser talks to: sign-in, uploads, and the signed Storage URLs for previews.
// A hosted project is https://<ref>.supabase.co, but a self-hosted or custom-domain Supabase isn't on
// supabase.co, and a policy that only names supabase.co would block sign-in there. So allow exactly the
// project this build was configured with, and fall back to supabase.co if the URL is missing or invalid.
function supabaseSources(): { http: string; ws: string } {
  try {
    const { origin } = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "");
    return { http: origin, ws: origin.replace(/^http/, "ws") };
  } catch {
    return { http: "https://*.supabase.co", ws: "wss://*.supabase.co" };
  }
}
const supabase = supabaseSources();

// With STORAGE_DRIVER=s3 the browser also talks to the bucket: uploads, and signed URLs for previews. Like the
// Supabase URL, this is read when the app is built.
function s3Sources(): string[] {
  if (process.env.STORAGE_DRIVER?.trim() !== "s3") return [];
  try {
    const endpoint = new URL(process.env.S3_ENDPOINT ?? "");
    const bucket = process.env.S3_BUCKET?.trim();
    const pathStyle = /^(1|true|yes|on)$/i.test(process.env.S3_FORCE_PATH_STYLE?.trim() ?? "");
    // Virtual-hosted-style URLs are on the bucket's own subdomain
    return [pathStyle || !bucket ? endpoint.origin : `${endpoint.protocol}//${bucket}.${endpoint.host}`];
  } catch {
    return [];
  }
}
const s3 = s3Sources();

const nextConfig: NextConfig = {
  // Emits .next/standalone for the Docker image (ignored by Vercel)
  output: "standalone",
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // Prevent clickjacking attacks
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          // Enable browser XSS protection
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          // Referrer policy for privacy
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          // Permissions policy - restrict unnecessary features
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          // HSTS - Force HTTPS
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
          // Content Security Policy
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`, // Next.js inline bootstrap scripts
              "style-src 'self' 'unsafe-inline'",
              ["img-src 'self' data: blob: https:", ...s3].join(" "), // Logos and previews from signed Storage URLs
              "font-src 'self' data:", // Inter is self-hosted by next/font
              ["connect-src 'self'", supabase.http, supabase.ws, ...s3].join(" "), // Supabase API/Realtime, and uploads to the S3 bucket
              ["media-src 'self' blob:", supabase.http, ...s3].join(" "), // Video and audio previews (signed Storage URLs)
              ["frame-src 'self'", supabase.http, ...s3, "https://view.officeapps.live.com"].join(" "), // PDF previews and the Office viewer
              "frame-ancestors 'none'", // Equivalent to X-Frame-Options: DENY
            ].join('; '),
          },
        ],
      },
      {
        // STORAGE_DRIVER=local serves the files itself: the PDF preview is a frame of this app, so these
        // answers may be framed by it (the rest of the headers above still apply)
        source: '/api/storage/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
        ],
      },
    ];
  },
};

export default nextConfig;
