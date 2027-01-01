// Every Forge UI component in one place, inside a nested Theme whose accent, radius and
// density you can change live. The browser tests drive this page under all three targets.
import {
  Accordion, ActionFan, Alert, Avatar, Badge, Bar, Breadcrumbs, Button, ButtonGroup, Card, CardContent, CardHeader,
  CardTitle, Code, Container, Dialog, Drawer, EmptyState, Grid, Heading, Hud, HudSlot, Icon, IconButton, Image, Kbd,
  Menu, PageHeader, Pagination, Popover, Progress, RadioGroup, Row, SearchInput, SegmentedControl, Select, Skeleton, Slider,
  Spinner, Stack, Stat, Switch, Table, Text, TextInput, Textarea, Theme, Toaster, Tooltip, getTheme, themes, toast,
  useDisclosure, type Column, type Density, type Radius,
} from "forge:ui";
import { href, navigate, useSearchParams } from "forge:navigation";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import anvil from "../_assets/anvil.svg";
import { GlassLab } from "../_lib/glass-lab";
import { useRelay } from "../_lib/relay-context";
import { DEFAULT_PLAYGROUND, accents, sectionFor, sections, themeJsx, type Playground } from "../_lib/relay-state";

export const meta = {
  title: "Component gallery · Relay",
  description: "Every Forge UI component, with a live theme playground.",
};

interface Service {
  name: string;
  owner: string;
  latency: number;
  status: "Healthy" | "Degraded";
}

const services: Service[] = [
  { name: "Gateway", owner: "Platform", latency: 42, status: "Healthy" },
  { name: "Billing", owner: "Payments", latency: 118, status: "Degraded" },
  { name: "Search", owner: "Discovery", latency: 67, status: "Healthy" },
  { name: "Auth", owner: "Identity", latency: 23, status: "Healthy" },
];

const columns: Column<Service>[] = [
  { key: "name", header: "Service", sortable: true },
  { key: "owner", header: "Owner" },
  { key: "latency", header: "p95 latency", sortable: true, align: "end", cell: (row) => `${row.latency} ms` },
  {
    key: "status", header: "Status",
    cell: (row) => <Badge tone={row.status === "Healthy" ? "success" : "warning"} dot>{row.status}</Badge>,
  },
];

function Section({ id, children }: { id: string; children: React.ReactNode }) {
  const title = sections.find((section) => section.id === id)?.title ?? id;
  // Deep links (`?c=<id>`) and the command palette scroll to and focus a section.
  return (
    <Card id={`section-${id}`} tabIndex={-1} aria-labelledby={`section-${id}-title`} className="relay-section">
      <CardHeader><CardTitle id={`section-${id}-title`}>{title}</CardTitle></CardHeader>
      <CardContent><Stack>{children}</Stack></CardContent>
    </Card>
  );
}

/** Scrolls a section to the top of the page and moves focus there, as a deep link does. */
function reveal(id: string) {
  const el = document.getElementById(`section-${id}`);
  el?.scrollIntoView({ block: "start" });
  el?.focus({ preventScroll: true });
}

/** Every section one tap away. It stays at the top while the page scrolls and marks where you are. */
function JumpBar() {
  const bar = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState<string>(sections[0].id);
  useEffect(() => {
    // The current section is the last one to start above a line a third of the way down the
    // screen: one read per frame, only while scrolling.
    const found = sections.flatMap(({ id }) => document.getElementById(`section-${id}`) ?? []);
    let frame = 0;
    const read = () => {
      frame = 0;
      const started = found.filter((el) => el.getBoundingClientRect().top <= innerHeight * 0.34);
      setCurrent((started.at(-1) ?? found[0]).id.replace("section-", ""));
    };
    const schedule = () => { frame ||= requestAnimationFrame(read); };
    schedule();
    addEventListener("scroll", schedule, { passive: true });
    addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener("scroll", schedule);
      removeEventListener("resize", schedule);
    };
  }, []);
  useEffect(() => {
    // Keep the current link in view without moving the page.
    const link = bar.current?.querySelector<HTMLElement>("[aria-current]");
    if (bar.current && link) bar.current.scrollLeft = link.offsetLeft - (bar.current.clientWidth - link.offsetWidth) / 2;
  }, [current]);
  const open = (id: string) => (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void navigate(`/components?c=${id}`, { scroll: false, replace: true });
    reveal(id);
  };
  return (
    <nav ref={bar} className="relay-jump" aria-label="Gallery sections">
      {sections.map(({ id, title }) => (
        <a key={id} href={href(`/components?c=${id}`)} aria-current={id === current ? "true" : undefined} onClick={open(id)}>{title}</a>
      ))}
    </nav>
  );
}

/** Copies `text`; reports success only once the clipboard took it, otherwise offers the text to copy by hand. */
async function copyText(text: string, done: string, fallback: (text: string) => void) {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    toast({ title: done, tone: "success" });
  } catch {
    fallback(text);
  }
}

function ThemePreview({ playground, title }: { playground: Playground; title: string }) {
  const base = getTheme(playground.look)?.settings ?? {};
  return (
    <Theme preset={playground.look} theme={base.theme ?? "inherit"} accent={playground.custom.trim() || playground.accent || undefined}
      radius={playground.radius || undefined} density={playground.density || undefined} className="relay-preview">
      <Stack gap="sm">
        <Text size="sm"><strong>{title}</strong> · {getTheme(playground.look)?.label}</Text>
        <Code>{themeJsx(playground)}</Code>
        <Row><Button size="sm">Primary</Button><Button size="sm" variant="secondary">Secondary</Button></Row>
        <Row><Badge tone="success" dot>Healthy</Badge><Badge>Draft</Badge></Row>
        <Progress label="Rollout" value={64} showValue />
        <Switch label="Live updates" defaultChecked />
      </Stack>
    </Theme>
  );
}

export default function Gallery() {
  // A look is a named preset; the controls below override single settings of it.
  // The playground lives in Relay's saved document (see layout.tsx), so a saved copy reopens with it.
  const { doc: { playground }, setPlayground } = useRelay();
  const { look, accent, custom, radius: radiusChoice, density: densityChoice } = playground;
  const set = (patch: Partial<Playground>) => setPlayground((prev) => ({ ...prev, ...patch }));
  const setCustom = (value: string) => set({ custom: value });
  const setRadius = (value: Radius | "") => set({ radius: value });
  const setDensity = (value: Density | "") => set({ density: value });
  const compare = useDisclosure();
  const [manual, setManual] = useState<string | null>(null);
  const target = sectionFor(useSearchParams().get("c"));
  useEffect(() => {
    if (!target) return;
    // After the router's own scroll handling.
    const frame = requestAnimationFrame(() => reveal(target));
    return () => cancelAnimationFrame(frame);
  }, [target]);
  const base = getTheme(look)?.settings ?? {};
  const radius = radiusChoice || base.radius || "md";
  const density = densityChoice || base.density || "comfortable";
  const [saving, setSaving] = useState(false);
  const [live, setLive] = useState(true);
  const [serviceSearch, setServiceSearch] = useState("");
  const [page, setPage] = useState(1);
  const [health, setHealth] = useState(72);
  const drawer = useDisclosure();
  const query = serviceSearch.trim().toLowerCase();
  const visibleServices = services.filter(({ name, owner, status }) =>
    [name, owner, status].some((text) => text.toLowerCase().includes(query)));

  return (
    <main className="relay-main" id="main">
      <Theme preset={look} theme={base.theme ?? "inherit"} accent={custom || accent || undefined} radius={radiusChoice || undefined}
        density={densityChoice || undefined} id="playground" className="relay-playground">
        <Container size="wide">
          <Stack gap="lg">
            <PageHeader
              title="Component gallery"
              description="Change the accent, corners and density, and every component below follows."
              eyebrow={<Breadcrumbs items={[{ label: "Workspace", href: "/" }, { label: "Component gallery" }]} />}
              actions={<ActionFan label="Theme actions" actions={[
                { id: "copy", label: "Copy theme", icon: <Icon name="copy" />,
                  onSelect: () => void copyText(themeJsx(playground), "Copied", setManual) },
                { id: "compare", label: "Compare", icon: <Icon name="search" />, onSelect: compare.onOpen },
                { id: "reset", label: "Reset", icon: <Icon name="x" />, onSelect: () => {
                  setPlayground(DEFAULT_PLAYGROUND);
                  toast("Theme reset to the defaults");
                } },
              ]} />}
            />

            <JumpBar />

            <Section id="theme">
              <Select label="Look" description={getTheme(look)?.description} value={look} onChange={(event) => {
                setPlayground({ ...DEFAULT_PLAYGROUND, look: event.currentTarget.value });
              }}>
                {themes.map((theme) => <option key={theme.name} value={theme.name}>{theme.label}</option>)}
              </Select>
              <Grid columns={2}>
                <Select label="Accent" value={accent} onChange={(event) => {
                  const value = event.currentTarget.value;
                  set({ custom: "", accent: accents.find((name) => name === value) ?? "" });
                }}>
                  <option value="">From the look</option>
                  {accents.map((name) => <option key={name} value={name}>{name}</option>)}
                </Select>
                <TextInput label="Custom accent" description="Any CSS color. Its hue becomes an accessible palette."
                  placeholder="#0a7f5a" value={custom} onChange={(event) => setCustom(event.currentTarget.value)} />
              </Grid>
              <Row gap="lg" align="end">
                <SegmentedControl name="radius" label="Corners" value={radius} onValueChange={(value) => setRadius(value as Radius)}
                  options={["none", "sm", "md", "lg", "full"].map((value) => ({ value, label: value }))} />
                <SegmentedControl name="density" label="Density" value={density} onValueChange={(value) => setDensity(value as Density)}
                  options={[{ value: "compact", label: "Compact" }, { value: "comfortable", label: "Comfortable" }, { value: "spacious", label: "Spacious" }]} />
              </Row>
            </Section>

            <Section id="actions">
              <Row>
                <Button id="primary">Primary</Button>
                <Button variant="secondary">Secondary</Button>
                <Button variant="soft">Soft</Button>
                <Button variant="ghost">Ghost</Button>
                <Button variant="danger">Danger</Button>
                <Button variant="link">Link</Button>
              </Row>
              <Row>
                <Button id="save" loading={saving} onClick={() => {
                  setSaving(true);
                  setTimeout(() => {
                    setSaving(false);
                    toast({ title: "Changes saved", tone: "success" });
                  }, 400);
                }}>Save changes</Button>
                <ButtonGroup label="Zoom">
                  <Button variant="secondary" size="sm" aria-label="Zoom out"><Icon name="minus" /></Button>
                  <Button variant="secondary" size="sm">100%</Button>
                  <Button variant="secondary" size="sm" aria-label="Zoom in"><Icon name="plus" /></Button>
                </ButtonGroup>
                <Tooltip content="Copy the share link">
                  <IconButton label="Copy link" onClick={() => void copyText(location.href, "Link copied", setManual)}><Icon name="copy" /></IconButton>
                </Tooltip>
                <Menu label="Release" items={[
                  { label: "Rename", icon: <Icon name="settings" />, onSelect: () => toast("Renamed") },
                  { label: "Duplicate", icon: <Icon name="copy" />, shortcut: "⌘D", onSelect: () => toast("Duplicated") },
                  { label: "Archive", disabled: true },
                  { separator: true },
                  { label: "Delete", danger: true, icon: <Icon name="trash" />, onSelect: () => toast({ title: "Deleted", tone: "danger" }) },
                ]} />
                <Popover label="Filters">
                  <Stack gap="sm">
                    <Heading level={3} size="sm">Filter services</Heading>
                    <Switch label="Only degraded" />
                    <Text size="sm" tone="muted">Press <Kbd>Esc</Kbd> to close.</Text>
                  </Stack>
                </Popover>
                <Button variant="secondary" onClick={drawer.onOpen}>Open details</Button>
                <ActionFan label="Release actions" direction="up" align="start" actions={[
                  { id: "share", label: "Share", icon: <Icon name="external" />, onSelect: () => toast("Shared") },
                  { id: "duplicate", label: "Duplicate", icon: <Icon name="copy" />, onSelect: () => toast("Duplicated") },
                  { id: "star", label: "Star", icon: <Icon name="star" />, onSelect: () => toast("Starred") },
                ]} />
              </Row>
            </Section>

            <Section id="fields">
              <Grid columns={2}>
                <Stack>
                  <Switch label="Live updates" description="Refresh metrics as they arrive." checked={live}
                    onChange={(event) => setLive(event.currentTarget.checked)} />
                  <Slider label="Health" min={0} max={100} value={health} showValue
                    onChange={(event) => setHealth(event.currentTarget.valueAsNumber)} />
                </Stack>
                <RadioGroup name="channel" label="Release channel" defaultValue="stable" options={[
                  { value: "stable", label: "Stable", description: "Tested builds, monthly." },
                  { value: "beta", label: "Beta", description: "New features, weekly." },
                  { value: "nightly", label: "Nightly", disabled: true },
                ]} />
              </Grid>
            </Section>

            <Section id="status">
              <Grid columns={4}>
                <Stat label="Deploys" value="128" change="+12%" trend="up" hint="vs last week" />
                <Stat label="Failures" value="3" change="-40%" trend="down" />
                <Stat label="Median build" value="42 s" />
                <Row><Avatar name="Ada Lovelace" /><Avatar name="Grace Hopper" size="sm" /><Spinner label="Syncing" /></Row>
              </Grid>
              <Progress label="Rollout" value={64} showValue />
              <Progress label="Indexing" />
              <Skeleton lines={3} />
              <Stack gap="sm">
                <div className="relay-service-filter">
                  <SearchInput label="Search services" description="Filter by service, owner or status." clearLabel="Clear service search"
                    value={serviceSearch} onValueChange={setServiceSearch} />
                </div>
                <Text role="status" size="sm" tone="muted">{visibleServices.length} of {services.length} services</Text>
                <Table caption="Services" columns={columns} rows={visibleServices} rowKey={(row) => row.name}
                  empty="No services match your search." striped />
              </Stack>
              <Row justify="between">
                <Text size="sm" tone="muted">Page {page} of 9</Text>
                <Pagination page={page} pageCount={9} onPageChange={setPage} />
              </Row>
              <EmptyState title="No incidents" description="Everything has been quiet for 12 days."
                icon={<Icon name="check" size={20} />} action={<Button variant="secondary">View history</Button>} />
              <Alert tone="warning" title="Billing is degraded" actions={<Button size="sm" variant="secondary">Open runbook</Button>}>
                p95 latency is above the <Code>100 ms</Code> objective.
              </Alert>
            </Section>

            <Section id="disclosure">
              <Grid columns={2}>
                <Accordion items={[
                  { value: "what", title: "What is Forge UI?", content: "A component library built into the forge binary." },
                  { value: "theme", title: "How do I theme it?", content: "Pass accent, radius and density to Theme, or override tokens." },
                  { value: "offline", title: "Does it work offline?", content: "Yes. Single-file builds inline the styles and scripts." },
                ]} />
                <Image src={anvil} alt="An anvil glowing in a dark forge" width={640} height={360} rounded priority />
              </Grid>
            </Section>

            <Section id="hud">
              <div className="relay-stage">
                <Hud>
                  <HudSlot position="top-left" panel><Bar label="Health" value={health} tone={health < 30 ? "danger" : "success"} showValue /></HudSlot>
                  <HudSlot position="top-right" panel><Text size="sm"><strong>Score</strong> 12,480</Text></HudSlot>
                  <HudSlot position="bottom" interactive>
                    <Button size="sm" variant="secondary" iconStart={<Icon name="bolt" />} onClick={() => setHealth((value) => Math.max(0, value - 15))}>
                      Take a hit
                    </Button>
                  </HudSlot>
                </Hud>
              </div>
            </Section>

            <Section id="glass">
              <GlassLab />
            </Section>
          </Stack>
        </Container>
        <Drawer open={drawer.open} onOpenChange={drawer.setOpen} title="Gateway" description="Edge routing for every region."
          footer={<Button onClick={drawer.onClose}>Done</Button>}>
          <Stack>
            <Stat label="p95 latency" value="42 ms" change="-8%" trend="down" />
            <Progress label="Error budget" value={88} tone="success" showValue />
          </Stack>
        </Drawer>
        <Dialog open={compare.open} onOpenChange={compare.setOpen} title="Compare themes" size="lg"
          description="The default look beside your current settings." footer={<Button onClick={compare.onClose}>Done</Button>}>
          <div className="relay-compare">
            <ThemePreview playground={DEFAULT_PLAYGROUND} title="Original" />
            <ThemePreview playground={playground} title="Current" />
          </div>
        </Dialog>
        <Dialog open={manual !== null} onOpenChange={(open) => { if (!open) setManual(null); }} title="Copy it yourself"
          description="This browser did not allow copying to the clipboard. Select the text and copy it."
          footer={<Button onClick={() => setManual(null)}>Done</Button>}>
          <Textarea label="Text to copy" readOnly rows={4} value={manual ?? ""} autoFocus
            onFocus={(event) => event.currentTarget.select()} />
        </Dialog>
        <Toaster label="Gallery notifications" />
      </Theme>
    </main>
  );
}
