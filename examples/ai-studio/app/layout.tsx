import type { ReactNode } from "react";
import { Theme } from "forge:ui";
import "./studio.css";

export default function Layout({ children }: { children: ReactNode }) {
  return <Theme preset="graphite" theme="dark" accent="cobalt" density="comfortable">{children}</Theme>;
}
