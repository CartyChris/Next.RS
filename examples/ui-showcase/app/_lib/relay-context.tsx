import { createContext, useContext } from "react";
import { DEFAULT_DOC, type Playground, type RelayDoc } from "./relay-state";

export interface RelayDocument {
  doc: RelayDoc;
  setPlayground: (next: Playground | ((prev: Playground) => Playground)) => void;
}

/** The layout owns the saved document; pages read and change it through this context. */
export const RelayContext = createContext<RelayDocument>({ doc: DEFAULT_DOC, setPlayground: () => {} });

export const useRelay = () => useContext(RelayContext);
