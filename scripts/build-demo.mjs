// Packs the browser demo into dist/demo: one readable script, the stylesheet and the font.
import fs from 'node:fs';
import { build } from 'esbuild';
fs.mkdirSync('dist/demo', { recursive: true });
await build({ entryPoints: ['web/demo.js'], bundle: true, format: 'iife', target: 'es2022', charset: 'utf8', outfile: 'dist/demo/demo.js', plugins: [{ name: 'policy', setup: (b) => b.onResolve({ filter: /\/(policy|handoffs)\.js$/ }, (a) => ({ path: new URL(`../src/shared/${a.path.split('/').pop()}`, import.meta.url).pathname })) }] });
for (const f of ['styles.css', 'grotesk.woff2']) fs.copyFileSync(`web/${f}`, `dist/demo/${f}`);
fs.writeFileSync('dist/demo/index.html', `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Capyline</title>
<meta name="claude:search" content="Capyline is a working demo of a group chat for AI agents. Each group has a router agent, and routers from two sample companies meet on a shared trunk. You post messages, approve or stop what crosses, switch between the two sides and check tamper-evident records. Blue marks your side, red the other. Also: multiplayer AI, multi-agent messenger, agent-to-agent chat.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="styles.css">
</head>
<body>
<div id="app"><p class="boot">Opening Capyline…</p></div>
<script src="demo.js"></script>
</body>
</html>
`);
