import {
  Alert, Button, CommandPalette, Container, Icon, IconButton, Nav, NavLink, Select, Theme, Toaster, themes, toast,
  useDisclosure, useHotkey, type Command,
} from "forge:ui";
import { useDocument } from "forge:file";
import { href, navigate, usePathname } from "forge:navigation";
import { useCallback, type ReactNode } from "react";
import { RelayContext, RelaySync, type RelayDocument } from "./_lib/relay-context";
import { DEFAULT_DOC, DEFAULT_PLAYGROUND, catalog, parseRelayDoc, sections, type ColorTheme, type RelayDoc } from "./_lib/relay-state";
import "./relay.css";

function isColorTheme(value: string): value is ColorTheme {
  return value === "system" || value === "light" || value === "dark";
}

const looks = themes.map((theme) => theme.name);
const sectionTitle = (id: string) => sections.find((section) => section.id === id)?.title ?? "";
const goTo = (id: string) => () => void navigate(`/components?c=${id}`, { scroll: false });

// Every section and component of the gallery, searchable by name, section and use case.
const galleryCommands: Command[] = [
  ...sections.map((section) => ({
    id: `section-${section.id}`, label: section.title, hint: "Section", group: "Gallery sections",
    keywords: catalog.filter((entry) => entry.section === section.id).map((entry) => entry.name).join(" "),
    icon: <Icon name="spark" />, onSelect: goTo(section.id),
  })),
  ...catalog.map((entry) => ({
    id: `component-${entry.id}`, label: entry.name, hint: sectionTitle(entry.section), group: "Components",
    keywords: `${sectionTitle(entry.section)} ${entry.keywords}`, onSelect: goTo(entry.id),
  })),
];

export default function RootLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // The scheme and the gallery's theme playground live in this file's saved document.
  const [raw, setRaw, file] = useDocument<RelayDoc>(DEFAULT_DOC, { name: "relay", version: 1, draft: true, shortcut: false });
  const doc = parseRelayDoc(raw, looks);
  const theme = doc.scheme;
  const setTheme = (scheme: ColorTheme) => setRaw((prev) => ({ ...parseRelayDoc(prev, looks), scheme }));
  const setPlayground = useCallback<RelayDocument["setPlayground"]>((next) => setRaw((prev) => {
    const current = parseRelayDoc(prev, looks);
    return { ...current, playground: typeof next === "function" ? next(current.playground) : next };
  }), [setRaw]);
  const save = async () => {
    try {
      if (await file.save()) toast({ title: "Saved relay.html", description: "Open it to continue with this theme.", tone: "success" });
    } catch {
      toast({ title: "Saving needs the single-file build", description: "Run forge build --target single-html, open dist/index.html, then save.", tone: "warning" });
    }
  };
  const palette = useDisclosure();
  useHotkey("mod+k", (event) => {
    event.preventDefault();
    palette.toggle();
  });
  useHotkey("mod+s", (event) => {
    event.preventDefault();
    void save();
  });
  const lookCommands: Command[] = themes.map((look) => ({
    id: `look-${look.name}`, label: `Use the ${look.label} look`, hint: "Look", group: "Look",
    icon: <Icon name="spark" />,
    onSelect: () => {
      setPlayground({ ...DEFAULT_PLAYGROUND, look: look.name });
      void navigate("/components?c=theme", { scroll: false });
    },
  }));
  const title = pathname === "/guide" ? "Component guide" : pathname === "/components" ? "Component gallery" : "Overview";

  return (
    <RelayContext.Provider value={{ doc, setPlayground }}>
      <Theme theme={theme} accent="violet" className="relay">
        <div className="relay-shell">
          <aside className="relay-sidebar">
            <a className="relay-brand" href={href("/")} aria-label="Relay home">
              <span className="relay-mark" aria-hidden="true" />
              Relay
            </a>
            <Nav label="Workspace" className="relay-nav">
              <NavLink href={href("/")} current={pathname === "/"}>
                <span className="relay-nav-icon relay-nav-icon--overview" aria-hidden="true" />
                Overview
              </NavLink>
              <NavLink href={href("/guide")} current={pathname === "/guide"}>
                <span className="relay-nav-icon relay-nav-icon--guide" aria-hidden="true" />
                Component guide
              </NavLink>
              <NavLink href={href("/components")} current={pathname === "/components"}>
                <span className="relay-nav-icon relay-nav-icon--gallery" aria-hidden="true" />
                Component gallery
              </NavLink>
            </Nav>
            <div className="relay-sidebar-foot">
              <span className="relay-sidebar-foot-dot" aria-hidden="true" />
              Forge UI showcase
            </div>
          </aside>
          <div className="relay-main-column">
            <header className="relay-topbar">
              <Container size="wide" className="relay-topbar-inner">
                <p className="relay-breadcrumb">
                  <span className="relay-breadcrumb-root">Workspace <span aria-hidden="true">/</span>{" "}</span>
                  <strong>{title}</strong>
                </p>
                <IconButton label="Search commands" size="sm" className="relay-search" onClick={palette.onOpen}>
                  <Icon name="search" />
                </IconButton>
                <Button size="sm" variant={file.dirty ? "primary" : "secondary"}
                  className="relay-save" onClick={() => void save()} aria-keyshortcuts="Control+S Meta+S">
                  {file.dirty ? "Save*" : "Save"}
                </Button>
                <Select
                  label="Color theme"
                  className="relay-theme-select"
                  value={theme}
                  onChange={({ currentTarget }) => {
                    if (isColorTheme(currentTarget.value)) setTheme(currentTarget.value);
                  }}
                >
                  <option value="system">System</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </Select>
              </Container>
            </header>
            {file.error != null && (
              <Container size="wide" className="relay-banner">
                <Alert tone="danger" title="This file could not be opened as saved">{file.error.message}</Alert>
              </Container>
            )}
            <RelaySync doc={doc} onUseServer={setRaw} />
            {file.draft != null && (
              <Container size="wide" className="relay-banner">
                <Alert tone="info" title="Unsaved changes from your last visit" actions={
                  <>
                    <Button size="sm" onClick={file.restoreDraft}>Restore</Button>
                    <Button size="sm" variant="secondary" onClick={file.discardDraft}>Discard</Button>
                  </>
                }>Relay closed before they were saved.</Alert>
              </Container>
            )}
            {children}
          </div>
        </div>
        {pathname !== "/components" && <Toaster label="Relay notifications" />}
        <CommandPalette
          open={palette.open}
          onOpenChange={palette.setOpen}
          empty="Nothing matches. Try a component name or a use case such as “loading” or “form”."
          commands={[
            { id: "overview", label: "Overview", group: "Go to", href: "/", icon: <Icon name="home" /> },
            { id: "guide", label: "Component guide", group: "Go to", href: "/guide", icon: <Icon name="info" /> },
            { id: "gallery", label: "Component gallery", group: "Go to", href: "/components", icon: <Icon name="spark" /> },
            { id: "light", label: "Use light theme", group: "Theme", icon: <Icon name="sun" />, onSelect: () => setTheme("light") },
            { id: "dark", label: "Use dark theme", group: "Theme", icon: <Icon name="moon" />, onSelect: () => setTheme("dark") },
            { id: "system", label: "Follow system theme", group: "Theme", icon: <Icon name="settings" />, onSelect: () => setTheme("system") },
            ...lookCommands,
            ...galleryCommands,
          ]}
        />
      </Theme>
    </RelayContext.Provider>
  );
}
