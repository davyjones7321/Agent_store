import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./style.css";

export const metadata: Metadata = {
  title: "Agent Store | GST invoice pilot",
  description: "Manage GST invoice extraction, prepaid credit and receipts.",
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en-IN"><body>
    <header className="site-header"><nav className="shell" aria-label="Main navigation">
      <Link href="/" className="brand">Agent Store</Link>
      <div><Link href="/">Fixture playground</Link><Link href="/owner">Owner dashboard</Link></div>
    </nav></header>
    <main className="shell">{children}</main>
  </body></html>;
}
