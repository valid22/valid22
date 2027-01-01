// Local preview: the README in light and dark at GitHub's width. `npm run preview`, then open the link.
// `npm run preview -- --out file.html` writes the same page as one self-contained file instead.
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

async function page(inline) {
  const readme = await readFile(new URL('README.md', root), 'utf8');
  const show = async (theme) => {
    // The page shows both themes at once, so pick the source here instead of by media query.
    let html = readme.replace(/<source[^>]*srcset="([^"]+)"[^>]*><img src="([^"]+)"/g, (_, dark, light) => `<img src="${theme === 'dark' ? dark : light}"`);
    if (inline)
      for (const [, src] of html.matchAll(/src="(profile\/[^"]+)"/g))
        html = html.replace(src, `data:image/svg+xml;base64,${(await readFile(new URL(src, root))).toString('base64')}`);
    return `<section class="${theme}"><h2>${theme === 'dark' ? 'Dark' : 'Light'}</h2><article>${html}</article></section>`;
  };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Profile README preview</title>
<meta name="claude:search" content="Preview of a GitHub profile README built from animated SVG cards, shown in light and dark at GitHub's README width.">
<style>
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,880px),1fr))}
section{padding:24px 16px 48px}
.light{background:#fff;color:#1f2328;color-scheme:light}.dark{background:#0d1117;color:#f0f6fc;color-scheme:dark}
h2,article{max-width:846px;margin:0 auto}h2{font-size:14px;margin-bottom:12px}
p{margin:0 0 16px}img{max-width:100%;vertical-align:middle;box-sizing:content-box}
</style></head><body>${await show('light')}${await show('dark')}</body></html>`;
}

const out = process.argv.indexOf('--out');
if (out > 0) {
  await writeFile(process.argv[out + 1], await page(true));
  console.log(`Wrote ${process.argv[out + 1]}`);
} else {
  const port = Number(process.env.PORT) || 4173;
  createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    try {
      const card = pathname.match(/^\/profile\/cards\/([\w-]+\.svg)$/);
      if (card) return res.setHeader('Content-Type', 'image/svg+xml').end(await readFile(new URL(`profile/cards/${card[1]}`, root)));
      if (pathname === '/') return res.setHeader('Content-Type', 'text/html; charset=utf-8').end(await page(false));
      res.writeHead(404).end();
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  }).listen(port, '127.0.0.1', () => console.log(`Preview: http://localhost:${port}`));
}
