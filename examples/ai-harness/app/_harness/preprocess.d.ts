export type Vocab = Record<string, number> | Map<string, number>;
export type PreprocessSpec = { version: 1; lowercase: "ascii"; token_regex: "[a-z0-9]+"; normalisation: "l2"; dtype: "float32" };
export function tokenize(text: string): string[];
export function vocabMap(vocab: unknown): Map<string, number>;
export function vectorize(text: string, vocab: Vocab): Float32Array;
export function validateSpec(spec: unknown): PreprocessSpec;
export function splitSnippets(text: string): string[];
