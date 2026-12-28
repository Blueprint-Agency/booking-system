import type { Metadata } from "next";
import { headers } from "next/headers";
import { Manrope } from "next/font/google";
import { Toaster } from "sonner";
import { getBrand, isStudioPaused } from "@/lib/brand";
import { getApiBaseUrl } from "@/lib/api-url";
import { earlyReadsScript } from "@/lib/early-reads";
import { NONCE_HEADER } from "@/lib/security-headers";
import { isPlatformHost, tenantSlugFromHost } from "@/lib/tenant-host";
import { BrandProvider } from "@/components/brand/brand-provider";
import { StudioGate } from "@/components/studio-gate";
import { TelemetryUser } from "@/components/telemetry-user";
import { ViewTransitionGuard } from "@/components/layout/view-transition-guard";
import { DisplayPrefsSync } from "@/components/display-prefs-sync";
import { MaintenanceGate } from "@/components/maintenance-gate";
import { DISPLAY_PREFS_SCRIPT } from "@/lib/display-prefs";
import "./globals.css";

// Self-hosted via next/font (same pattern as fe-portal) — no render-blocking
// request to fonts.googleapis.com on first paint.
const sans = Manrope({ subsets: ["latin"], variable: "--font-sans" });

/**
 * The tab title, the description and the icons are the studio's, resolved from
 * the request's hostname (`lib/brand.ts`). Static metadata here would put one
 * studio's name in every other studio's browser tab.
 *
 * The icon falls back to `/brand/platform-mark.svg` only when the studio has
 * supplied none, and that file is the platform's own mark — a fallback must be
 * nobody's branding, never another tenant's.
 *
 * There is no `apple` fallback for the same reason in reverse: an
 * apple-touch-icon is what a member pins to their home screen, so if the studio
 * has supplied nothing there is nothing honest to put there, and the platform
 * mark on a member's home screen would name the wrong business.
 */
export async function generateMetadata(): Promise<Metadata> {
  const brand = await getBrand();
  return {
    title: brand.tagline ? `${brand.name} — ${brand.tagline}` : brand.name,
    description: brand.tagline ?? `Book classes, workshops and private sessions at ${brand.name}.`,
    icons: {
      icon: brand.faviconUrl ?? "/brand/platform-mark.svg",
      ...(brand.faviconUrl ? { apple: brand.faviconUrl } : {}),
    },
    ...(brand.ogImageUrl ? { openGraph: { images: [brand.ogImageUrl] } } : {}),
  };
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Resolved once, on the server, and handed to the client components that
  // render it — so the studio's name is on the first paint rather than
  // replacing the platform's after a fetch.
  const brand = await getBrand();
  const paused = await isStudioPaused();
  const request = await headers();
  const host = request.get("host");
  // Ours to put on the scripts below; Next puts it on its own (`proxy.ts`). The
  // browser hides a nonce from script, so React cannot match it on hydration.
  const nonce = request.get(NONCE_HEADER) ?? undefined;
  const onPlatformHost = isPlatformHost(host);
  const slug = tenantSlugFromHost(host);

  return (
    // `data-scroll-behavior` tells Next the smooth scrolling in `globals.css` is
    // deliberate, so it turns it off while it restores scroll on a navigation.
    // `suppressHydrationWarning`: the head script sets the member's theme and
    // text size on this element before React hydrates (`lib/display-prefs.ts`).
    <html lang="en" className={sans.variable} data-scroll-behavior="smooth" suppressHydrationWarning>
      <head>
        <script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: DISPLAY_PREFS_SCRIPT }} />
        {slug && !paused && (
          <script
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{
              __html: earlyReadsScript({
                apiBaseUrl: getApiBaseUrl(),
                slug,
                warnUnread: process.env.NODE_ENV === "development",
              }),
            }}
          />
        )}
      </head>
      <body className="antialiased">
        <DisplayPrefsSync />
        <ViewTransitionGuard />
        <BrandProvider brand={brand}>
          <MaintenanceGate>
            <StudioGate paused={paused}>{children}</StudioGate>
          </MaintenanceGate>
        </BrandProvider>
        {/* The platform's own address has no studio, so no member session to read. */}
        {!onPlatformHost && <TelemetryUser />}
        <Toaster position="top-center" richColors />
      </body>
    </html>
  );
}
