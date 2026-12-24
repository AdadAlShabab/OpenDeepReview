declare module "turndown-plugin-gfm" {
  export const gfm: (turndownService: unknown) => void;
  export const highlightedCodeBlock: (turndownService: unknown) => void;
  export const strikethrough: (turndownService: unknown) => void;
  export const tables: (turndownService: unknown) => void;
  export const taskListItems: (turndownService: unknown) => void;
}
