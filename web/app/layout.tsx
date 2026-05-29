import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "OnchainEmissary",
  description:
    "Discover events emitted by any Arbitrum smart contract and select which to monitor.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
