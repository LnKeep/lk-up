// A font file imported `with { type: "file" }` (contracts §66.9, §135.4): Bun gives its path — on
// disk, or `/$bunfs/...` inside the compiled binary.
declare module "*.ttf" {
  const path: string;
  export default path;
}
