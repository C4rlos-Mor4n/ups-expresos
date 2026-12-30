import type { NextConfig } from "next";

/**
 * Panel administrativo de UPS GO. Se sirve bajo /panel (el gateway envía /panel → web y el resto → API)
 * y se empaqueta como `standalone` para Docker.
 */
const isDev = process.env.NODE_ENV !== "production";

/**
 * Política de contenido: solo recursos propios, salvo los mosaicos de OpenStreetMap que usa el mapa de Leaflet.
 * Next.js inserta scripts en línea para hidratar, y Leaflet aplica estilos en línea a mapa y marcadores,
 * de ahí 'unsafe-inline' (sin nonces no hay forma de evitarlo en páginas estáticas).
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "font-src 'self' data:",
  `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const nextConfig: NextConfig = {
  basePath: "/panel",
  output: "standalone",
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Strict-Transport-Security", value: "max-age=15552000" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
