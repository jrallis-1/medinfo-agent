import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "medinfo-agent · demo",
  description:
    "A medical-information inquiry agent: triage, adverse-event intake, grounded research over FDA labels and trials, verified draft, human review.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // browser extensions often add attributes to <html>/<body> before hydration
    <html lang="en" suppressHydrationWarning>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
