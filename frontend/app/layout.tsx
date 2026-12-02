import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import "@/ui/styles.css";
import "@/ui/mobile.css";
import "@/ui/approval.css";
import "../public/select-control.css";
import { SelectControls } from "@/components/select-controls";

export const metadata: Metadata = {
  title: "KPOS Pro — KRA eTIMS Multi-Platform POS",
  description: "Vanbransa ProPos — offline-first point of sale for bar and restaurant service.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#140e08",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&family=Outfit:wght@400;500;600;700;800&display=swap"
          rel="stylesheet"
        />
      </head>
      <body className="dark-mode">
        <SelectControls />
        <div id="app-container">{children}</div>
      </body>
    </html>
  );
}
