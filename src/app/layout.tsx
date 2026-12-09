import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "medinfo-agent · demo",
  description:
    "A medical-information inquiry agent: triage, adverse-event intake, grounded research over FDA labels and trials, verified draft, human review.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
