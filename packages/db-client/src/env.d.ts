// Vite asset import used by the web worker: the URL of the wa-sqlite WebAssembly binary.
declare module "*.wasm?url" {
  const url: string;
  export default url;
}

// The VFS examples ship as plain JavaScript without declarations.
declare module "wa-sqlite/src/examples/OPFSCoopSyncVFS.js" {
  export class OPFSCoopSyncVFS {
    static create(name: string, module: unknown): Promise<OPFSCoopSyncVFS>;
    readonly name: string;
    close(): Promise<void>;
  }
}

declare module "wa-sqlite/src/examples/MemoryVFS.js" {
  export class MemoryVFS {
    static create(name: string, module: unknown): Promise<MemoryVFS>;
    readonly name: string;
    close(): Promise<void>;
  }
}
