/**
 * Security headers for every response.
 *
 * The Content-Security-Policy is ENFORCED. It was run as report-only first and the
 * live site (landing, admin, retro facilitate and participant pages, diagnostics) showed
 * no violations. When a page needs a new external source (script, style, image, font,
 * connection), add it to the matching directive below. To switch back to report-only for
 * a trial, send the same value as `Content-Security-Policy-Report-Only` instead.
 */
const isDev = process.env.NODE_ENV !== 'production';
const policy = [
  "default-src 'self'",
  // Next.js emits inline bootstrap scripts, so 'unsafe-inline' stays until nonces are added.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https://*.supabase.co",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
  "worker-src 'self' blob:",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Content-Security-Policy', value: policy },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  typedRoutes: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  // Keep @react-pdf/* out of the webpack server bundle. When webpack bundles it
  // into the RSC/route chunk, React.createElement calls resolve to Next's React
  // while @react-pdf/reconciler uses its own copy, producing "Minified React
  // error #31" at render time. Marking these packages external makes them load
  // via native Node require with a single, consistent React instance.
  serverExternalPackages: [
    '@react-pdf/renderer',
    '@react-pdf/reconciler',
  ],
};

module.exports = nextConfig;
