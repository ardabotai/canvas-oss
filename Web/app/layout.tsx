import type { Metadata, Viewport } from "next";
import { PostHogProvider } from "@/components/PostHogProvider";
import { brand } from "@/lib/brand";
import {
  CAST_RECEIVER_BOOT,
  CAST_RECEIVER_HEAD,
  CAST_RECEIVER_START,
} from "@/lib/cast-receiver-boot";
import "./globals.css";
export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.NOVA_PUBLIC_ORIGIN || "https://canvas.ardabot.ai",
  ),
  applicationName: brand.name,
  title: brand.title,
  description: brand.description,
  alternates: { canonical: "/" },
  openGraph: {
    type: "website",
    locale: "en_US",
    siteName: brand.name,
    title: brand.shareTitle,
    description: brand.description,
    url: "/",
  },
  twitter: {
    card: "summary_large_image",
    title: brand.shareTitle,
    description: brand.description,
    images: [{ url: "/opengraph-image?weather-v1", alt: brand.imageAlt }],
  },
  appleWebApp: {
    capable: true,
    title: brand.name,
    statusBarStyle: "black-translucent",
  },
  other: { "apple-mobile-web-app-capable": "yes" },
  formatDetection: { telephone: false },
  robots: { index: false, follow: false },
};
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#f5f4f0",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <script
          id="nova-cast-receiver-head"
          data-nova-cast-boot={CAST_RECEIVER_BOOT}
          dangerouslySetInnerHTML={{ __html: CAST_RECEIVER_HEAD }}
        />
        <script
          id="nova-cast-receiver-start"
          data-nova-cast-boot={CAST_RECEIVER_BOOT}
          dangerouslySetInnerHTML={{ __html: CAST_RECEIVER_START }}
        />
      </head>
      <body>
        <PostHogProvider>{children}</PostHogProvider>
      </body>
    </html>
  );
}
