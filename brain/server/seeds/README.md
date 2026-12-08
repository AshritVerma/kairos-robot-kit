The prebuilt reading index lives here: `class-texts-store.json` (your readings),
`class-transcripts-store.json` and `moments-store.json` (past sessions, if you add
them). `npm run setup` or `npm run seed:class-texts` writes them, and the brain
loads them when it starts, so it doesn't pay to embed the readings again.

They hold passages of your readings and transcripts, so they stay on your machine:
git ignores the JSON files in this folder. Docker Compose mounts the folder into the
container (see docs/setup.md).
