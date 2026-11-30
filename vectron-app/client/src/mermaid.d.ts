// mermaid 11.13.0 ships an empty dist/mermaid.d.ts, so TypeScript reports
// "File '.../mermaid/dist/mermaid.d.ts' is not a module" for the default
// import and the client build (tsc) fails. This ambient declaration
// provides the small part of the API VECTRON actually uses (initialize +
// render). Remove it if mermaid is upgraded to a version with working
// bundled types.
declare module "mermaid" {
  interface MermaidRenderResult {
    svg: string;
    bindFunctions?: (element: Element) => void;
  }
  interface MermaidAPI {
    initialize: (config: Record<string, unknown>) => void;
    render: (id: string, text: string) => Promise<MermaidRenderResult>;
  }
  const mermaid: MermaidAPI;
  export default mermaid;
}
