import type { ReactNode } from "react";
import { Theme } from "forge:ui";
import "./lab.css";

export default function Layout({ children }: { children: ReactNode }) {
  return <Theme preset="graphite" theme="dark" accent="gold" density="comfortable">{children}</Theme>;
}
