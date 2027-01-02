import type { Metadata, Viewport } from "next";
import { Manrope } from "next/font/google";
import { Toaster } from "sonner";
import { getBrand } from "@/lib/brand";
import { BrandProvider } from "@/components/brand/brand-provider";
import { headers } from "next/headers";
import { AppLoader } from "@/components/layout/app-loader";
import { MaintenanceGate } from "@/components/layout/maintenance-gate";
import { getApiBaseUrl } from "@/lib/api-url";
import { earlyReadsScript } from "@/lib/early-reads";
import { pageReads, shellReads } from "@/lib/page-reads";
import { NONCE_HEADER } from "@/lib/security-headers";
import { ADDRESS_HEADER, isSuperPortalHost, tenantSlugFromHost } from "@/lib/tenant-host";
import { TelemetryUser } from "@/components/telemetry-user";
import { ConfirmHost } from "@/components/ui/confirm-dialog";
import "./globals.css";

const sans = Manrope({ subsets: ["latin"], variable: "--font-sans" });

/**
 * Without `cover` an iPhone reports every `env(safe-area-inset-*)` as 0, and the
 * instructor's tab bar sits under the home indicator.
 */
export const viewport: Viewport = { viewportFit: "cover" };

/**
 * The tab title is the studio's, resolved from the request's hostname
 * (`lib/brand.ts`). A staff member with two studios open has two tabs, and they
 * have to be tellable apart.
 */
export async function generateMetadata(): Promise<Metadata> {
  const brand = await getBrand();
  return {
    title: `${brand.name} — Admin`,
    description: `Studio operations console for ${brand.name}.`,
    ...(brand.faviconUrl ? { icons: { icon: brand.faviconUrl } } : {}),
  };
}

/**
 * No auth provider: both products hold a Better Auth session as a bearer token
 * in the page's own storage (`lib/portal-auth.ts`), which needs none.
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const brand = await getBrand();
  // Maintenance closes studios, never the super portal: it is where it is
  // switched off, so its hostname gets no maintenance screen.
  const request = await headers();
  const host = request.get("host");
  const superPortal = isSuperPortalHost(host);
  const slug = tenantSlugFromHost(host);
  const address = request.get(ADDRESS_HEADER);

  return (
    <html lang="en" className={sans.variable}>
      <body className="font-sans antialiased bg-paper text-ink">
        {/* First in the body, not in the head: an inline script waits for the
            stylesheet, and there it would hold up the head's other scripts. */}
        {slug && address && (
          <script
            // The browser hides a nonce from script, so React cannot match it on hydration.
            nonce={request.get(NONCE_HEADER) ?? undefined}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{
              __html: earlyReadsScript({
                apiBaseUrl: getApiBaseUrl(),
                slug,
                shell: shellReads(address),
                page: pageReads(address, brand.timezone),
                warnUnread: process.env.NODE_ENV === "development",
              }),
            }}
          />
        )}
        <AppLoader />
        <BrandProvider brand={brand}>
          {superPortal ? children : <MaintenanceGate>{children}</MaintenanceGate>}
          <ConfirmHost />
        </BrandProvider>
        <TelemetryUser />
        <Toaster position="top-right" richColors />
      </body>
    </html>
  );
}
