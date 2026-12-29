import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Alert, Button, Container, TextInput, themes } from "forge:ui";
import { DEFAULT_DOC, parseRelayDoc, type Playground, type RelayDoc } from "./relay-state";
import type { DocSync, SyncState } from "./doc-sync";

export interface RelayDocument {
  doc: RelayDoc;
  setPlayground: (next: Playground | ((prev: Playground) => Playground)) => void;
}

/** The layout owns the saved document; pages read and change it through this context. */
export const RelayContext = createContext<RelayDocument>({ doc: DEFAULT_DOC, setPlayground: () => {} });

export const useRelay = () => useContext(RelayContext);

// Server sync exists only in the server build; single-html and static never load doc-sync.
const loadSync = import.meta.env.TARGET === "server" ? () => import("./doc-sync") : null;
const looks = themes.map((theme) => theme.name);

/** Syncs the document to /api/docs/relay; shows sign-in and conflict banners. */
export function RelaySync(props: { doc: RelayDoc; onUseServer: (doc: RelayDoc) => void }) {
  const banner = useSyncBanner(props);
  return banner && <Container size="wide" className="relay-banner">{banner}</Container>;
}

// A hook (it owns the sync and its state) that returns the banner to show, if any.
function useSyncBanner({ doc, onUseServer }: { doc: RelayDoc; onUseServer: (doc: RelayDoc) => void }) {
  const sync = useRef<DocSync<RelayDoc> | null>(null);
  const latest = useRef(doc);
  latest.current = doc;
  const [state, setState] = useState<SyncState<RelayDoc> | null>(null);
  const [passcode, setPasscode] = useState("");
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (!loadSync) return;
    let off = () => {};
    let live = true;
    void loadSync().then(({ createDocSync }) => {
      if (!live) return;
      const s = createDocSync<RelayDoc>({ id: "relay", version: 1, parse: (data) => parseRelayDoc(data, looks) });
      sync.current = s;
      const unsubscribe = s.subscribe(setState);
      const flush = () => void s.flush();
      addEventListener("online", flush);
      off = () => {
        unsubscribe();
        removeEventListener("online", flush);
      };
      void s.start(latest.current);
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  useEffect(() => {
    void sync.current?.save(doc);
  }, [doc]);

  if (!state || hidden) return null;
  if (state.status === "conflict" && state.conflict) {
    return (
      <Alert tone="warning" title="This document changed on the server" actions={
        <>
          <Button size="sm" onClick={() => void sync.current?.keepMine()}>Keep mine</Button>
          <Button size="sm" variant="secondary" onClick={() => {
            const server = sync.current?.useServer();
            if (server) onUseServer(server);
          }}>Use server</Button>
        </>
      }>
        Mine: {state.conflict.local.scheme}, {state.conflict.local.playground.look}. Server: {state.conflict.server.scheme},{" "}
        {state.conflict.server.playground.look}.
      </Alert>
    );
  }
  if (state.status === "signed-out") {
    return (
      <Alert tone="info" title="Sync this document to the server" actions={
        <>
          <Button size="sm" disabled={!passcode} onClick={() => void sync.current?.signIn(passcode).then((ok) => ok && setPasscode(""))}>
            Connect
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setHidden(true)}>Not now</Button>
        </>
      }>
        <TextInput label="Passcode" type="password" autoComplete="off" value={passcode}
          onChange={(event) => setPasscode(event.currentTarget.value)} error={state.error ?? undefined} />
      </Alert>
    );
  }
  if (state.status === "offline") return <Alert tone="info" title="Offline">Changes are saved here and sent when you reconnect.</Alert>;
  if (state.status === "error") return <Alert tone="danger" title="Sync stopped">{state.error}</Alert>;
  return null;
}
