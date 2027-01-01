// Draws every card twice (light and dark) into profile/cards/ and writes README.md.
// Everything is driven by profile/config.json and, once fetched, profile/data/github.json.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import * as simpleIcons from 'simple-icons';
import subsetFont from 'subset-font';

const here = (path) => new URL(path, import.meta.url);
const config = JSON.parse(await readFile(here('config.json'), 'utf8'));
// PALETTE=blue npm run render tries a palette without editing the config.
const paletteName = process.env.PALETTE || config.palette;
const palette = config.palettes[paletteName];
if (!palette) throw new Error(`Unknown palette "${paletteName}". Choose one of: ${Object.keys(config.palettes).join(', ')}`);
// "grouped" shows every project under its domain, "top" only the first four in the config.
const layout = process.env.LAYOUT || config.projectLayout;
if (!['grouped', 'top'].includes(layout)) throw new Error(`Unknown projectLayout "${layout}". Choose grouped or top.`);
const grouped = layout === 'grouped';
const domains = grouped ? [...new Set(config.projects.map((p) => p.domain ?? 'More'))] : [];
const projects = grouped
  ? domains.flatMap((d) => config.projects.filter((p) => (p.domain ?? 'More') === d))
  : config.projects.slice(0, 4);
const fonts = {
  400: await readFile(here('fonts/JetBrainsMono-Regular.ttf')),
  700: await readFile(here('fonts/JetBrainsMono-Bold.ttf')),
};
const FULL = 1280;
const HALF = 630;
const LINK = 290;
const PAD = 40;

// ---------------------------------------------------------------- helpers

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (n) => +n.toFixed(2);
const fmt = (n) => n.toLocaleString('en-US');
const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
const range = (n) => Array.from({ length: n }, (_, i) => i);
const textWidth = (s, size) => [...s].length * size * 0.6; // JetBrains Mono: every glyph is 0.6em wide

function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mix(a, b, t) {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [x, y] = [rgb(a), rgb(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

/** Largest font size that fits, then an ellipsis if even the smallest does not. */
function fit(text, width, size, min = size * 0.8) {
  while (size > min && textWidth(text, size) > width) size -= 0.5;
  const max = Math.floor(width / (size * 0.6));
  const chars = [...text];
  return { size, text: chars.length > max ? chars.slice(0, max - 3).join('').trimEnd() + '...' : text };
}

function wrap(text, width, size, maxLines) {
  const max = Math.floor(width / (size * 0.6));
  const lines = [''];
  for (const word of text.split(/\s+/)) {
    const next = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (next.length <= max || !lines.at(-1)) lines[lines.length - 1] = next;
    else lines.push(word);
  }
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, max - 3).trimEnd() + '...';
  }
  return lines;
}

/** A rounded square as path data, so that many of them can share one element. */
const squarePath = (x, y, s, r) =>
  `M${num(x + r)} ${num(y)}h${num(s - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${num(s - 2 * r)}a${r} ${r} 0 0 1-${r} ${r}h-${num(s - 2 * r)}a${r} ${r} 0 0 1-${r}-${r}v-${num(s - 2 * r)}a${r} ${r} 0 0 1 ${r}-${r}z`;

/** White or near-black, whichever reads better on the given colour. */
function inkOn(hex) {
  const [red, green, blue] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * red + 0.587 * green + 0.114 * blue > 150 ? '#0A0A0A' : '#FFFFFF';
}

const dayMs = 86400000;
const parseDay = (iso) => Date.parse(`${iso}T00:00:00Z`);
const showDate = (iso, parts) => new Date(parseDay(iso)).toLocaleDateString('en-US', { ...parts, timeZone: 'UTC' });
const showDay = (iso) => showDate(iso, { month: 'short', day: 'numeric' });
const showMonth = (iso) => showDate(iso, { month: 'short', year: 'numeric' });

// ---------------------------------------------------------------- card

/**
 * One SVG. Elements sit in their finished state and the keyframes only take them away and bring them
 * back, so a viewer without animation (or with reduced motion) sees the finished card.
 */
class Card {
  constructor(file, width, height, theme, { loop = 12, label }) {
    Object.assign(this, { file, width, height, theme, loop, label });
    this.c = { ...palette[theme] };
    this.sq = this.c.squares;
    this.body = [];
    this.defs = [];
    this.css = [];
    this.delays = new Set();
    this.used = { 400: new Set(), 700: new Set() };
  }

  add(...parts) { this.body.push(...parts); return this; }

  /** Class names for an animation that starts `delay` seconds into the loop. */
  anim(kind, delay) {
    const d = Math.round(Math.max(0, delay) * 50);
    this.delays.add(d);
    return `class="${kind} d${d}"`;
  }

  square(x, y, s, fill, { r = Math.max(2, s * 0.18), kind = 'pop', delay, extra = '' } = {}) {
    return `<rect x="${num(x)}" y="${num(y)}" width="${num(s)}" height="${num(s)}" rx="${num(r)}" fill="${fill}" ${delay === undefined ? '' : this.anim(kind, delay)} ${extra}/>`;
  }

  text(x, y, str, { size = 20, fill = this.c.text, weight = 400, anchor, kind = 'fade', delay } = {}) {
    for (const ch of String(str)) this.used[weight].add(ch);
    return `<text x="${num(x)}" y="${num(y)}" font-size="${size}" fill="${fill}"${weight === 700 ? ' font-weight="700"' : ''}${anchor ? ` text-anchor="${anchor}"` : ''} ${delay === undefined ? '' : this.anim(kind, delay)}>${esc(str)}</text>`;
  }

  heading(title, note) {
    this.add(this.square(PAD, 34, 16, this.sq[3]), this.text(PAD + 28, 49, title, { size: 22, weight: 700 }));
    if (note) this.add(this.text(this.width - PAD, 48, note, { size: 18, fill: this.c.muted, anchor: 'end' }));
    return this;
  }

  sampleLabel() {
    const w = textWidth('Sample data', 18) + 20;
    const x = this.width - PAD - w;
    this.add(
      `<rect x="${x}" y="28" width="${w}" height="28" rx="5" fill="${this.sq[0]}" stroke="${this.c.border}"/>`,
      this.text(x + 10, 48, 'Sample data', { size: 18, fill: this.c.muted }),
    );
  }

  async save() {
    const faces = [];
    for (const weight of [400, 700]) {
      if (!this.used[weight].size) continue;
      const font = await subsetFont(fonts[weight], [...this.used[weight]].sort().join(''), { targetFormat: 'woff2' });
      faces.push(`@font-face{font-family:"JBM";font-weight:${weight};src:url(data:font/woff2;base64,${font.toString('base64')}) format("woff2")}`);
    }
    const D = this.loop;
    const pct = (s) => `${num((s / D) * 100)}%`;
    const out = D * 0.9; // the clear starts here, offset by each element's own delay
    const style = [
      ...faces,
      'text{font-family:"JBM",ui-monospace,Menlo,Consolas,monospace;font-variant-ligatures:none;white-space:pre}',
      `.pop,.fade,.drop,.flip,.noise,.sweep{animation-duration:${D}s;animation-iteration-count:infinite;animation-fill-mode:both;animation-timing-function:ease-out;transform-box:fill-box;transform-origin:center}`,
      '.pop{animation-name:pop}.fade{animation-name:fade}.drop{animation-name:drop}.flip{animation-name:flip}.noise{animation-name:noise}',
      `@keyframes pop{0%{opacity:0;transform:scale(0)}${pct(0.25)}{opacity:1;transform:scale(1.15)}${pct(0.4)},${pct(out)}{opacity:1;transform:none}${pct(out + 0.3)},to{opacity:0;transform:scale(0)}}`,
      `@keyframes fade{0%{opacity:0}${pct(0.3)},${pct(out)}{opacity:1}${pct(out + 0.3)},to{opacity:0}}`,
      `@keyframes drop{0%{opacity:0;transform:translateY(-60px)}${pct(0.3)}{opacity:1;transform:translateY(3px)}${pct(0.42)},${pct(out)}{opacity:1;transform:none}${pct(out + 0.3)},to{opacity:0;transform:none}}`,
      `@keyframes flip{0%{opacity:0;transform:scaleX(0)}${pct(0.08)}{opacity:1}${pct(0.35)}{transform:scaleX(1.05)}${pct(0.5)},${pct(out)}{opacity:1;transform:none}${pct(out + 0.3)},to{opacity:0;transform:scaleX(0)}}`,
      ...this.css,
      [...this.delays].sort((a, b) => a - b).map((d) => `.d${d}{animation-delay:${num(d / 50)}s}`).join(''),
      '@media(prefers-reduced-motion:reduce){*{animation:none!important}}',
    ].join('\n');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.width} ${this.height}" width="${this.width}" height="${this.height}" role="img" aria-label="${esc(this.label)}">
<style>${style}</style>
${this.defs.length ? `<defs>${this.defs.join('')}</defs>\n` : ''}<rect x="1" y="1" width="${this.width - 2}" height="${this.height - 2}" rx="14" fill="${this.c.card}" stroke="${this.c.border}" stroke-width="2"/>
${this.body.join('\n')}
</svg>
`.replace(/ +(\/?>)/g, '$1');
    await writeFile(here(`cards/${this.file}-${this.theme}.svg`), svg);
  }
}

// ---------------------------------------------------------------- icons

// Simple line icons (24x24) for logos that simple-icons does not carry.
const LINE_ICONS = {
  aws: 'M7 17h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.1 10.1 3.5 3.5 0 0 0 7 17zM8 21h8',
  xgboost: 'M10 3h4v4h-4zM4 10h4v4H4zM16 10h4v4h-4zM12 7v2M6 10V9h12v1M6 14v3M18 14v3M4 17h4v4H4zM16 17h4v4h-4z',
  linkedin: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM7.5 10.5V17M7.5 7v.2M11.5 17v-6.5M11.5 13.5a2.5 2.5 0 0 1 5 0V17',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18',
  generic: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
};

function icon(slug, x, y, size, color) {
  const brand = simpleIcons[`si${slug[0].toUpperCase()}${slug.slice(1)}`];
  const at = `transform="translate(${num(x)} ${num(y)}) scale(${num(size / 24)})"`;
  if (!LINE_ICONS[slug] && brand) return `<path ${at} fill="${color}" d="${brand.path}"/>`;
  if (!LINE_ICONS[slug]) console.warn(`No logo for "${slug}": using a generic icon.`);
  return `<path ${at} fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="${LINE_ICONS[slug] ?? LINE_ICONS.generic}"/>`;
}

// ---------------------------------------------------------------- pixel font, 5x7

const GLYPHS = Object.fromEntries(
  `A 01110 10001 10001 11111 10001 10001 10001
B 11110 10001 10001 11110 10001 10001 11110
C 01111 10000 10000 10000 10000 10000 01111
D 11110 10001 10001 10001 10001 10001 11110
E 11111 10000 10000 11110 10000 10000 11111
F 11111 10000 10000 11110 10000 10000 10000
G 01111 10000 10000 10011 10001 10001 01111
H 10001 10001 10001 11111 10001 10001 10001
I 11111 00100 00100 00100 00100 00100 11111
J 00111 00010 00010 00010 00010 10010 01100
K 10001 10010 10100 11000 10100 10010 10001
L 10000 10000 10000 10000 10000 10000 11111
M 10001 11011 10101 10101 10001 10001 10001
N 10001 11001 10101 10011 10001 10001 10001
O 01110 10001 10001 10001 10001 10001 01110
P 11110 10001 10001 11110 10000 10000 10000
Q 01110 10001 10001 10001 10101 10010 01101
R 11110 10001 10001 11110 10100 10010 10001
S 01111 10000 10000 01110 00001 00001 11110
T 11111 00100 00100 00100 00100 00100 00100
U 10001 10001 10001 10001 10001 10001 01110
V 10001 10001 10001 10001 10001 01010 00100
W 10001 10001 10001 10101 10101 11011 10001
X 10001 10001 01010 00100 01010 10001 10001
Y 10001 10001 01010 00100 00100 00100 00100
Z 11111 00001 00010 00100 01000 10000 11111
0 01110 10001 10011 10101 11001 10001 01110
1 00100 01100 00100 00100 00100 00100 01110
2 01110 10001 00001 00110 01000 10000 11111
3 11110 00001 00001 01110 00001 00001 11110
4 10010 10010 10010 11111 00010 00010 00010
5 11111 10000 11110 00001 00001 10001 01110
6 01110 10000 10000 11110 10001 10001 01110
7 11111 00001 00010 00100 00100 00100 00100
8 01110 10001 10001 01110 10001 10001 01110
9 01110 10001 10001 01111 00001 00001 01110`
    .split('\n')
    .map((line) => [line[0], line.slice(2).split(' ')]),
);

// ---------------------------------------------------------------- photo

const GRID = 40;
const SHADES = 7;

/** 40x40 cells: null for the plain background, else 0 (darkest) to 6 (brightest). */
async function readPortrait() {
  const { file, crop } = config.photo;
  const zoom = 4;
  const size = GRID * zoom;
  const { data } = await sharp(await readFile(here(file)))
    .extract({ left: crop.left, top: crop.top, width: crop.size, height: crop.size })
    .flatten({ background: '#fff' })
    .resize(size, size)
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const px = (i) => [data[i * 3], data[i * 3 + 1], data[i * 3 + 2]];

  // Flood in from the edges over near-white pixels, so bright spots inside the face are kept.
  const background = new Uint8Array(size * size);
  const queue = range(size).flatMap((i) => [i, i + size * (size - 1), i * size, i * size + size - 1]);
  while (queue.length) {
    const i = queue.pop();
    if (background[i] || Math.min(...px(i)) < 205) continue;
    background[i] = 1;
    const x = i % size;
    if (x > 0) queue.push(i - 1);
    if (x < size - 1) queue.push(i + 1);
    if (i >= size) queue.push(i - size);
    if (i < size * (size - 1)) queue.push(i + size);
  }

  // Pixels next to the background are blended with its white, so they say nothing about the photo.
  const nearBackground = (x, y) =>
    [-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => background[Math.min(size - 1, Math.max(0, y + dy)) * size + Math.min(size - 1, Math.max(0, x + dx))]));

  const light = range(GRID * GRID).map((cell) => {
    let sum = 0;
    let n = 0;
    for (const dy of range(zoom))
      for (const dx of range(zoom)) {
        const [x, y] = [(cell % GRID) * zoom + dx, Math.floor(cell / GRID) * zoom + dy];
        if (nearBackground(x, y)) continue;
        const [r, g, b] = px(y * size + x);
        sum += 0.3 * r + 0.6 * g + 0.1 * b;
        n++;
      }
    return n >= zoom ? sum / n : null;
  });

  // Mostly the photo's own tones, with a little equalising so the shades spread over the face.
  const sorted = light.filter((v) => v !== null).sort((a, b) => a - b);
  const at = (q) => sorted[Math.floor(q * (sorted.length - 1))];
  const [lo, hi] = [at(0.03), at(0.985)];
  return light.map((v) => {
    if (v === null) return null;
    const tone = Math.min(1, Math.max(0, (v - lo) / (hi - lo))) ** 1.15;
    const rank = sorted.findIndex((s) => s >= v) / sorted.length;
    return Math.min(SHADES - 1, Math.floor((tone * 0.8 + rank * 0.2) * SHADES));
  });
}

/** Seven shades, darkest first. On a light card shadows are the strong end; on a dark card highlights are. */
function portraitShades(theme, { squares: s, text }) {
  const stops = theme === 'light'
    ? [mix(s[4], text, 0.62), s[4], s[3], s[2], s[1]]
    : [s[1], s[2], s[3], s[4], mix(s[4], text, 0.72)];
  return range(SHADES).map((i) => {
    const p = (i / (SHADES - 1)) * (stops.length - 1);
    const k = Math.min(stops.length - 2, Math.floor(p));
    return mix(stops[k], stops[k + 1], p - k);
  });
}

// ---------------------------------------------------------------- data

/** Made-up numbers, only used when nothing has been fetched. Every card that shows them says so. */
function sampleData() {
  const rand = random(7);
  const end = parseDay('2026-12-31');
  const start = end - (52 * 7 + new Date(end).getUTCDay()) * dayMs;
  const days = range(Math.round((end - start) / dayMs) + 1).map((i) => {
    const busy = 0.45 + 0.35 * Math.sin(i / 23);
    const inStreak = i > 250 && i < 272;
    const count = inStreak || rand() < busy ? Math.ceil(rand() ** 2 * 12) : 0;
    return { date: new Date(start + i * dayMs).toISOString().slice(0, 10), count, level: count && Math.min(4, Math.ceil(count / 3)) };
  });
  return {
    sample: true,
    commits: 840, pullRequests: 62, issues: 18, stars: 35, repos: 27, followers: 20,
    languages: { Python: 58, TypeScript: 19, 'C++': 12, JavaScript: 7, Shell: 4 },
    calendar: { total: days.reduce((s, d) => s + d.count, 0), days },
  };
}

async function loadData() {
  try {
    return JSON.parse(await readFile(here('data/github.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.log('No fetched data: using sample data, labelled on the cards.');
    return sampleData();
  }
}

function findStreaks(days) {
  const runs = [];
  let run = null;
  days.forEach((d, i) => {
    if (!d.count) return void (run = null);
    if (!run) runs.push((run = { from: i, to: i }));
    run.to = i;
  });
  const length = (r) => (r ? r.to - r.from + 1 : 0);
  const longest = runs.reduce((best, r) => (length(r) > length(best) ? r : best), null);
  const last = runs.at(-1);
  // Today may still be empty, so a run that reached yesterday is current.
  const current = last && last.to >= days.length - 2 ? last : null;
  const describe = (r, none) => ({
    days: length(r), from: r?.from, to: r?.to,
    dates: r ? (r.from === r.to ? showDay(days[r.from].date) : `${showDay(days[r.from].date)} - ${showDay(days[r.to].date)}`) : none,
  });
  return { longest: describe(longest, 'No active days'), current: describe(current, 'None right now') };
}

/** Whole percentages that add up to exactly 100: the top four languages, then Other. */
function languageShares(languages) {
  const all = Object.entries(languages)
    .filter(([name, size]) => size > 0 && !config.excludeLanguages.includes(name))
    .sort((a, b) => b[1] - a[1]);
  const total = all.reduce((s, [, v]) => s + v, 0);
  if (!total) return [];
  const top = all.length === 5 ? all : all.slice(0, 4);
  const rest = all.slice(top.length).reduce((s, [, v]) => s + v, 0);
  if (rest) top.push(['Other', rest]);
  const shares = top.map(([name, v]) => ({ name, exact: (v / total) * 100, squares: Math.floor((v / total) * 100) }));
  const left = 100 - shares.reduce((s, x) => s + x.squares, 0);
  [...shares].sort((a, b) => (b.exact % 1) - (a.exact % 1)).slice(0, left).forEach((x) => x.squares++);
  return shares;
}

// ---------------------------------------------------------------- cards

function header(theme, portrait) {
  const card = new Card('header', FULL, 420, theme, { loop: 13, label: ALT.header });
  const { sq, c } = card;
  const rand = random(22);

  // Portrait: squares of one shade that arrive together share a path, which keeps 1600 squares light.
  const pitch = 9;
  const s = 7.6;
  const top = (420 - GRID * pitch) / 2;
  const shades = portraitShades(theme, c);
  const empty = [];
  const waves = new Map();
  portrait.forEach((shade, i) => {
    const [col, row] = [i % GRID, Math.floor(i / GRID)];
    const d = squarePath(PAD + col * pitch, top + row * pitch, s, 1.6);
    if (shade === null) return void empty.push(d);
    const wave = Math.round(((col + row) / 78) * 34 + rand() * 10);
    if (!waves.has(wave)) waves.set(wave, {});
    (waves.get(wave)[shade] ??= []).push(d);
  });
  card.add(`<path fill="${sq[0]}" d="${empty.join('')}"/>`);
  for (const [wave, byShade] of [...waves].sort((a, b) => a[0] - b[0]))
    card.add(`<g ${card.anim('fade', wave * 0.05)}>${Object.entries(byShade).map(([k, d]) => `<path fill="${shades[k]}" d="${d.join('')}"/>`).join('')}</g>`);

  // Name: a contribution graph whose squares turn into letters.
  const letters = [...config.name.toUpperCase()];
  const nameCols = letters.length * 6 - 1;
  const left = PAD + GRID * pitch + 40;
  const width = FULL - PAD - left;
  const p = Math.min(26, Math.floor(width / (nameCols + 2)));
  const cell = num(p * 0.84);
  const cols = Math.floor((width + p - cell) / p);
  const rows = 9;
  const gridTop = top + 6;
  const on = new Map();
  letters.forEach((ch, k) =>
    GLYPHS[ch].forEach((line, y) => [...line].forEach((bit, x) => bit === '1' && on.set(`${k * 6 + x + 1},${y + 1}`, k * 6 + x))));
  const at = (x, y) => [left + x * p, gridTop + y * p];
  const noise = {};
  const base = [];
  const lit = [];
  const clip = [];
  for (const x of range(cols))
    for (const y of range(rows)) {
      const [px, py] = at(x, y);
      const d = squarePath(px, py, cell, 3);
      base.push(d);
      const r = rand();
      const level = r < 0.45 ? 0 : r < 0.68 ? 1 : r < 0.84 ? 2 : r < 0.94 ? 3 : 4;
      if (level) ((noise[x] ??= {})[level] ??= []).push(d);
      if (on.has(`${x},${y}`)) {
        clip.push(d);
        lit.push(card.square(px, py, cell, sq[rand() < 0.72 ? 3 : 4], { r: 3, delay: 1.3 + (x / nameCols) * 1.5 + rand() * 0.12 }));
      }
    }
  card.add(`<path fill="${sq[0]}" d="${base.join('')}"/>`);
  // The random graph is part of the start, not of the finished card, so it rests invisible.
  card.css.push('.noise{opacity:0}@keyframes noise{0%{opacity:0}2%,8%{opacity:1}13%,to{opacity:0}}');
  for (const [x, byLevel] of Object.entries(noise))
    card.add(`<g ${card.anim('noise', (x / cols) * 1.3)}>${Object.entries(byLevel).map(([l, d]) => `<path fill="${sq[l]}" d="${d.join('')}"/>`).join('')}</g>`);
  card.add(...lit);

  // Light that sweeps across the letters, and rests outside them.
  const span = (nameCols + 2) * p;
  card.defs.push(
    `<clipPath id="name"><path d="${clip.join('')}"/></clipPath>`,
    '<linearGradient id="light"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".65"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>',
  );
  card.css.push(`.sweep{animation-name:sweep;animation-timing-function:ease-in-out}@keyframes sweep{0%,28%{transform:none}44%,58%{transform:translateX(${span + 200}px)}58.01%{transform:none}74%,to{transform:translateX(${span + 200}px)}}`);
  card.add(`<g clip-path="url(#name)"><rect class="sweep" x="${left - 200}" y="${gridTop}" width="180" height="${rows * p}" fill="url(#light)"/></g>`);

  const textTop = gridTop + rows * p;
  const space = top + GRID * pitch - textTop;
  const role = fit(config.role, width, 21, 17);
  card.add(card.text(left, textTop + space * 0.5, role.text, { size: role.size, weight: 700 }));
  const place = fit(config.location, width - 28, 19, 16);
  card.add(card.square(left, textTop + space * 0.5 + 24, 14, sq[3]), card.text(left + 26, textTop + space * 0.5 + 37, place.text, { size: place.size, fill: c.muted }));
  return card;
}

function about(theme) {
  const step = 58;
  const first = 112;
  const card = new Card('about', FULL, first + step * (config.about.length - 1) + 48, theme, { label: ALT.about });
  const { sq, c } = card;
  card.heading('git log --graph');
  const x = PAD + 20;
  const size = 21;
  const ch = size * 0.6;
  config.about.forEach((entry, i) => {
    const y = first + i * step;
    const delay = 0.2 + i * 0.6;
    const hash = createHash('sha1').update(entry.message).digest('hex').slice(0, 7);
    const baseline = y + 7;
    if (i < config.about.length - 1)
      for (const k of range(4)) card.add(card.square(x - 3, y + 17.5 + k * 8.5, 6, sq[2], { r: 1.5, delay: delay + 0.2 + k * 0.09 }));
    card.add(card.square(x - 10, y - 10, 20, i ? sq[2] : sq[3], { r: 4, delay }));
    let cursor = x + 36;
    card.add(card.text(cursor, baseline, hash, { size, fill: c.muted, delay: delay + 0.1 }));
    cursor += 8.5 * ch;
    if (!i) {
      const head = '(HEAD -> main)';
      const accent = theme === 'light' ? sq[3] : sq[4];
      card.add(card.text(cursor, baseline, head, { size, weight: 700, fill: accent, delay: delay + 0.15 }));
      cursor += (head.length + 1) * ch;
    }
    const dateWidth = textWidth(entry.date, 19);
    const message = fit(entry.message, FULL - PAD - dateWidth - 24 - cursor, size, 18);
    card.add(
      card.text(cursor, baseline, message.text, { size: message.size, delay: delay + 0.2 }),
      card.text(FULL - PAD, baseline, entry.date, { size: 19, fill: c.muted, anchor: 'end', delay: delay + 0.25 }),
    );
  });
  return card;
}

function stack(theme) {
  const gap = 14;
  const perRow = 8;
  const tile = (FULL - 2 * PAD - gap * (perRow - 1)) / perRow;
  const top = 78;
  const rows = Math.ceil(config.stack.length / perRow);
  const card = new Card('stack', FULL, num(top + rows * tile + (rows - 1) * gap + PAD), theme, { label: ALT.stack });
  const { sq, c } = card;
  card.heading('Stack');
  config.stack.forEach((tool, i) => {
    const [col, row] = [i % perRow, Math.floor(i / perRow)];
    const x = PAD + col * (tile + gap);
    const y = top + row * (tile + gap);
    const name = fit(tool.name, tile - 12, 18, 15);
    card.add(
      `<g ${card.anim('flip', 0.15 + col * 0.13 + row * 0.5)}><rect x="${num(x)}" y="${num(y)}" width="${num(tile)}" height="${num(tile)}" rx="12" fill="${sq[0]}"/>${icon(tool.icon, x + tile / 2 - 25, y + 30, 50, c.text)}${card.text(x + tile / 2, y + tile - 22, name.text, { size: name.size, anchor: 'middle' })}</g>`,
    );
  });
  return card;
}

const PAIR_HEIGHT = 400;

function stats(theme, data) {
  const card = new Card('stats', HALF, PAIR_HEIGHT, theme, { label: ALT.stats });
  const { sq, c } = card;
  card.heading('Stats', data.sample ? undefined : 'log scale');
  if (data.sample) card.sampleLabel();
  const towers = statList(data);
  const rows = 8;
  const pitch = 25;
  const cell = 21;
  const bottom = 340;
  const most = Math.log10(Math.max(10, ...towers.map(([, v]) => v)) + 1);
  const step = (HALF - 2 * PAD - 3 * pitch) / (towers.length - 1);
  towers.forEach(([label, value], i) => {
    const x = PAD + 2 + i * step;
    const height = value ? Math.max(1, Math.round((Math.log10(value + 1) / most) * rows)) : 0;
    const mid = x + (3 * pitch - 4) / 2;
    for (const level of range(height)) {
      const shade = sq[1 + Math.min(3, Math.floor((level / rows) * 4))];
      const y = bottom - (level + 1) * pitch;
      card.add(`<g ${card.anim('drop', 0.1 + i * 0.22 + level * 0.14)}>${range(3).map((k) => card.square(x + k * pitch, y, cell, shade, { r: 4 })).join('')}</g>`);
    }
    if (!height) card.add(...range(3).map((k) => card.square(x + k * pitch, bottom - pitch, cell, sq[0], { r: 4 })));
    card.add(
      card.text(mid, bottom - Math.max(1, height) * pitch - 12, fmt(value), { size: 23, weight: 700, anchor: 'middle', delay: 0.3 + i * 0.22 + height * 0.14 }),
      card.text(mid, bottom + 24, label, { size: 18, fill: c.muted, anchor: 'middle' }),
    );
  });
  return card;
}

function languages(theme, data) {
  const card = new Card('languages', HALF, PAIR_HEIGHT, theme, { label: ALT.languages });
  const { sq, c } = card;
  card.heading('Languages');
  if (data.sample) card.sampleLabel();
  const shares = languageShares(data.languages);
  const shades = theme === 'light' ? [sq[4], sq[3], sq[2], sq[1], mix(sq[0], c.muted, 0.25)] : [sq[4], sq[3], sq[2], sq[1], mix(sq[0], c.muted, 0.3)];
  // In grayscale the fifth shade would blend into the fourth, so it gets an outline instead.
  const extra = (i) => (palette.grayscale && i === 4 ? `stroke="${c.muted}" stroke-width="1.5"` : '');
  const pitch = 28.5;
  const cell = 24;
  const top = 80;
  const at = (n) => [PAD + (n % 10) * pitch, top + Math.floor(n / 10) * pitch];
  card.add(`<path fill="${sq[0]}" d="${range(100).map((n) => squarePath(...at(n), cell, 4)).join('')}"/>`);
  let n = 0;
  shares.forEach((share, i) => {
    const start = 0.1 + n * 0.028;
    for (const _ of range(share.squares)) card.add(card.square(...at(n), cell, shades[i], { r: 4, delay: 0.1 + n++ * 0.028, extra: extra(i) }));
    const x = PAD + 10 * pitch + 28;
    const y = top + 24 + i * 56;
    const name = fit(share.name, HALF - PAD - x - 32 - 58, 20, 15);
    card.add(
      card.square(x, y - 15, 18, shades[i], { r: 4, delay: start, extra: extra(i) }),
      card.text(x + 30, y, name.text, { size: name.size }),
      card.text(HALF - PAD, y, share.squares ? `${share.squares}%` : '<1%', { size: 20, weight: 700, anchor: 'end' }),
    );
  });
  if (!shares.length) card.add(card.text(PAD + 10 * pitch + 28, top + 24, 'No code yet', { size: 20, fill: c.muted }));
  return card;
}

function streak(theme, data) {
  const card = new Card('streak', FULL, 356, theme, { loop: 14, label: ALT.streak });
  const { sq, c } = card;
  const { days, total } = data.calendar;
  const { current, longest } = findStreaks(days);
  card.heading('The last year');
  if (data.sample) card.sampleLabel();

  const pitch = 17;
  const cell = 14;
  const top = 140;
  const offset = new Date(parseDay(days[0].date)).getUTCDay();
  const at = (i) => [PAD + Math.floor((i + offset) / 7) * pitch, top + ((i + offset) % 7) * pitch];
  const weeks = Math.ceil((days.length + offset) / 7);

  let lastLabel = -99;
  days.forEach((d, i) => {
    const week = Math.floor((i + offset) / 7);
    if (d.date.endsWith('-01') && week - lastLabel >= 4 && week < weeks - 2) {
      card.add(card.text(at(i)[0], top - 14, showDay(d.date).slice(0, 3), { size: 17, fill: c.muted }));
      lastLabel = week;
    }
  });

  card.add(`<path fill="${sq[0]}" d="${days.map((_, i) => squarePath(...at(i), cell, 3)).join('')}"/>`);
  days.forEach((d, i) => {
    if (d.level) card.add(card.square(...at(i), cell, sq[d.level], { r: 3, delay: 0.1 + (Math.floor((i + offset) / 7) / weeks) * 1.8 + ((i + offset) % 7) * 0.04 }));
  });

  // In grayscale the streak is hollow, because a ring around a white or black square would not show.
  const streakFill = palette.grayscale ? c.card : theme === 'light' ? sq[3] : sq[4];

  // Longest streak: each day gets a ring, in order, in two seconds at most.
  if (longest.days) {
    const beat = Math.min(0.12, 2 / longest.days);
    for (const k of range(longest.days)) {
      const [x, y] = at(longest.from + k);
      card.add(card.square(x - 0.5, y - 0.5, cell + 1, streakFill, { r: 3.5, delay: 2.6 + k * beat, extra: `stroke="${c.text}" stroke-width="2"` }));
    }
  }

  const keyY = top + 7 * pitch + 24;
  card.add(card.text(PAD, keyY + 13, 'Less', { size: 17, fill: c.muted }));
  range(5).forEach((l) => card.add(card.square(PAD + 52 + l * pitch, keyY, cell, sq[l], { r: 3 })));
  card.add(card.text(PAD + 52 + 5 * pitch + 7, keyY + 13, 'More', { size: 17, fill: c.muted }));
  card.add(
    card.square(PAD + 250, keyY, cell, streakFill, { r: 3, extra: `stroke="${c.text}" stroke-width="2"` }),
    card.text(PAD + 274, keyY + 13, 'Longest streak', { size: 17, fill: c.muted }),
  );

  const x = PAD + weeks * pitch + 36;
  [
    [fmt(total), 'contributions', `${showMonth(days[0].date)} - ${showMonth(days.at(-1).date)}`],
    [plural(current.days, 'day'), 'current streak', current.dates],
    [plural(longest.days, 'day'), 'longest streak', longest.dates],
  ].forEach(([value, label, dates], i) => {
    const y = 112 + i * 86;
    card.add(
      card.text(x, y, value, { size: 26, weight: 700, delay: 0.5 + i * 0.9 }),
      card.text(x, y + 24, label, { size: 17 }),
      card.text(x, y + 45, dates, { size: 17, fill: c.muted }),
    );
  });
  return card;
}

/** A small strip of contribution squares for decoration. It carries no data. */
function strip(card, right, y, cols, rows, pitch, seed, { delay = 0.1, shade } = {}) {
  const rand = random(seed);
  for (const col of range(cols))
    for (const row of range(rows)) {
      const level = Math.min(4, Math.floor(rand() * (0.6 + (col / cols) * 4.6)));
      const x = right - (cols - col) * pitch + pitch * 0.16;
      card.add(card.square(x, y + row * pitch, pitch * 0.84, card.sq[0], { r: 3 }));
      if (level) card.add(card.square(x, y + row * pitch, pitch * 0.84, shade ? mix(card.sq[0], shade, 0.25 + level * 0.1875) : card.sq[level], { r: 3, delay: delay + col * 0.06 + row * 0.05 }));
    }
}

/** Each domain keeps one shade, on the map, its heading and its projects. */
const domainShade = (sq, i) => sq[[4, 2, 3, 1][i % 4]];

function projectsHeading(theme) {
  const card = new Card('projects', FULL, grouped ? 74 + Math.ceil(domains.length / 4) * 92 : 96, theme, { label: ALT.projects });
  const { sq, c } = card;
  card.add(card.square(PAD, 39, 18, sq[3]), card.text(PAD + 32, 56, 'Projects', { size: 24, weight: 700 }));
  card.add(card.text(PAD + 32 + textWidth('Projects ', 24) + 10, 56, config.projectsHeading, { size: 20, fill: c.muted }));
  if (!grouped) {
    strip(card, FULL - PAD, 22, 24, 3, 18, 5);
    return card;
  }
  const gap = 24;
  const width = (FULL - 2 * PAD - 3 * gap) / 4;
  const count = 15;
  const pitch = (width + 3) / count;
  domains.forEach((domain, i) => {
    const x = PAD + (i % 4) * (width + gap);
    const y = 88 + Math.floor(i / 4) * 92;
    for (const k of range(count)) {
      card.add(card.square(x + k * pitch, y, pitch - 3, sq[0], { r: 3 }));
      card.add(card.square(x + k * pitch, y, pitch - 3, domainShade(sq, i), { r: 3, delay: 0.2 + i * 0.6 + k * 0.04 }));
    }
    const label = fit(domain, width, 18, 14);
    card.add(card.text(x, y + 44, label.text, { size: label.size, weight: 700 }));
  });
  return card;
}

function domainHeading(theme, domain, i) {
  const card = new Card(`domain-${i + 1}`, FULL, 68, theme, { label: domain });
  const shade = domainShade(card.sq, i);
  card.add(card.square(PAD, 24, 20, shade), card.text(PAD + 34, 41, domain, { size: 22, weight: 700 }));
  strip(card, FULL - PAD, 17, 30, 2, 18, 50 + i, { shade });
  return card;
}

const LANGUAGE_COLORS = {
  Python: '#3572A5', Vue: '#41b883', TypeScript: '#3178c6', JavaScript: '#f1e05a', 'C++': '#f34b7d', C: '#555555', Go: '#00ADD8',
  Rust: '#dea584', Java: '#b07219', 'Jupyter Notebook': '#DA5B0B', HTML: '#e34c26', CSS: '#663399', Shell: '#89e051', Ruby: '#701516', Swift: '#F05138', Kotlin: '#A97BFF',
};

function project(theme, p, i) {
  const card = new Card(`project-${i + 1}`, HALF, 282, theme, { label: projectAlt(p) });
  const { sq, c } = card;
  const pad = 32;
  const title = fit(p.name, HALF - 2 * pad - 140, 25, 19);
  card.add(card.text(pad, 58, title.text, { size: title.size, weight: 700 }));
  const shade = grouped ? domainShade(sq, domains.indexOf(p.domain ?? 'More')) : undefined;
  strip(card, HALF - pad, 32, 7, 2, 17, 31 + i * 7, { shade });
  wrap(p.description, HALF - 2 * pad, 19, 3).forEach((line, k) => card.add(card.text(pad, 102 + k * 29, line, { size: 19, fill: c.muted })));
  let x = pad;
  p.tags.forEach((tag, k) => {
    const w = textWidth(tag, 17) + 22;
    if (x + w > HALF - pad) return;
    card.add(`<g ${card.anim('pop', 0.5 + k * 0.16)}><rect x="${num(x)}" y="186" width="${num(w)}" height="32" rx="6" fill="${sq[0]}"/>${card.text(x + 11, 208, tag, { size: 17 })}</g>`);
    x += w + 10;
  });
  // The language sits on the last line by itself, so long tags never push into it.
  let bx = pad;
  const bottom = (label, color, weight, fill) => {
    card.add(card.square(bx, 238, 13, color, { r: 3.5 }), card.text(bx + 22, 250, label, { size: 17, weight, fill }));
    bx += 22 + textWidth(label, 17) + 26;
  };
  if (p.language) bottom(p.language, palette.grayscale ? sq[2] : LANGUAGE_COLORS[p.language] ?? sq[2], 400, c.muted);
  // Under a domain heading the focus is only worth repeating when it tells the projects apart.
  const peers = projects.filter((q) => q.domain === p.domain);
  if (p.focus && (!grouped || peers.some((q) => q.focus !== p.focus))) bottom(p.focus, theme === 'light' ? sq[3] : sq[4], 700, c.text);
  return card;
}

function link(theme, l, i) {
  const card = new Card(`link-${i + 1}`, LINK, 92, theme, { loop: 10, label: linkAlt(l) });
  const { sq, c } = card;
  const label = fit(l.label, LINK - 110, 22, 17);
  card.add(
    `<g ${card.anim('pop', 0.1 + i * 0.15)}><rect x="22" y="20" width="52" height="52" rx="9" fill="${sq[3]}"/>${icon(l.icon, 34, 32, 28, inkOn(sq[3]))}</g>`,
    card.text(92, 43, label.text, { size: label.size, weight: 700 }),
  );
  if (l.text) {
    const detail = fit(l.text, LINK - 92 - 18, 18, 14);
    card.add(card.text(92, 67, detail.text, { size: detail.size, fill: c.muted }));
  }
  return card;
}

function footer(theme) {
  const card = new Card('footer', FULL, 168, theme, { label: ALT.footer });
  const { sq, c } = card;
  card.add(
    card.text(PAD, 52, '$', { size: 21, fill: theme === 'light' ? sq[3] : sq[4], weight: 700 }),
    card.text(PAD + 26, 52, 'git push origin main', { size: 21, weight: 700 }),
  );
  const count = 60;
  const pitch = (FULL - 2 * PAD) / count;
  const cell = pitch - 3.5;
  for (const k of range(count)) {
    const x = PAD + k * pitch + 1.75;
    card.add(card.square(x, 76, cell, sq[0], { r: 3 }), card.square(x, 76, cell, sq[1 + Math.floor((k / count) * 4)], { r: 3, delay: 0.3 + k * 0.035 }));
  }
  card.add(card.text(PAD, 134, 'Everything up-to-date', { size: 21, fill: c.muted, delay: 2.6 }));
  return card;
}

// ---------------------------------------------------------------- words

const statList = (d) => [['Commits', d.commits], ['PRs', d.pullRequests], ['Issues', d.issues], ['Stars', d.stars], ['Repos', d.repos]];
const linkAlt = (l) => (l.text ? `${l.label}: ${l.text}` : l.label);
const projectAlt = (p) => `${p.name}: ${p.description} ${[p.language, p.focus].filter(Boolean).join(', ')}. ${p.tags.join(', ')}.`;

const unknown = [...config.name.toUpperCase()].filter((ch) => !GLYPHS[ch]);
if (!config.name || [...config.name].length > 8 || unknown.length)
  throw new Error(`config.json: "name" must be 1 to 8 letters or digits (A-Z, 0-9), got "${config.name}"`);

const data = await loadData();
const sampleNote = data.sample ? 'Sample data. ' : '';
const streaks = findStreaks(data.calendar.days);
const ALT = {
  header: `${config.name}. ${config.role}. ${config.location}.`,
  about: `About, as a git log. ${config.about.map((a) => `${a.date}: ${a.message}`).join('. ')}.`,
  stack: `Stack: ${config.stack.map((t) => t.name).join(', ')}.`,
  stats: `${sampleNote}GitHub stats: ${statList(data).map(([l, v]) => `${fmt(v)} ${l}`).join(', ')}.`,
  languages: `${sampleNote}Languages: ${languageShares(data.languages).map((s) => `${s.name} ${s.squares || '<1'}%`).join(', ')}.`,
  streak: `${sampleNote}${plural(data.calendar.total, 'contribution')} in the last year. Current streak: ${plural(streaks.current.days, 'day')} (${streaks.current.dates}). Longest streak: ${plural(streaks.longest.days, 'day')} (${streaks.longest.dates}).`,
  projects: `Projects: ${config.projectsHeading}.${grouped ? ` ${domains.join(', ')}.` : ''}`,
  footer: 'git push origin main. Everything up-to-date.',
};

// ---------------------------------------------------------------- write

await mkdir(here('cards/'), { recursive: true });
const portrait = await readPortrait();
const written = new Set();
for (const theme of ['light', 'dark']) {
  const cards = [
    header(theme, portrait), about(theme), stack(theme), stats(theme, data), languages(theme, data), streak(theme, data), projectsHeading(theme),
    ...domains.map((d, i) => domainHeading(theme, d, i)), ...projects.map((p, i) => project(theme, p, i)), ...config.links.map((l, i) => link(theme, l, i)), footer(theme),
  ];
  for (const card of cards) {
    await card.save();
    written.add(`${card.file}-${theme}.svg`);
  }
}
// Cards for projects or links that are no longer in the config.
for (const file of await readdir(here('cards/'))) if (file.endsWith('.svg') && !written.has(file)) await unlink(here(`cards/${file}`));

const picture = (file, alt, width, href) => {
  const img = `<picture><source media="(prefers-color-scheme: dark)" srcset="profile/cards/${file}-dark.svg"><img src="profile/cards/${file}-light.svg" width="${width}" alt="${esc(alt)}"></picture>`;
  return href ? `<a href="${esc(href)}">${img}</a>` : img;
};
const row = (...items) => `<p align="center">\n${items.join('\n')}\n</p>\n`;
const pairs = (items) => {
  const cards = items.map((p) => picture(`project-${projects.indexOf(p) + 1}`, projectAlt(p), '49%', p.url));
  return range(Math.ceil(cards.length / 2)).map((i) => row(...cards.slice(i * 2, i * 2 + 2)));
};
const readme = [
  '<!-- Made by profile/render.mjs. Edit profile/config.json instead of this file. -->\n',
  row(picture('header', ALT.header, '100%')),
  row(picture('about', ALT.about, '100%')),
  row(picture('stack', ALT.stack, '100%')),
  row(picture('stats', ALT.stats, '49%'), picture('languages', ALT.languages, '49%')),
  row(picture('streak', ALT.streak, '100%')),
  row(picture('projects', ALT.projects, '100%')),
  ...(grouped
    ? domains.flatMap((d, i) => [row(picture(`domain-${i + 1}`, d, '100%')), ...pairs(projects.filter((p) => (p.domain ?? 'More') === d))])
    : pairs(projects)),
  row(...config.links.map((l, i) => picture(`link-${i + 1}`, linkAlt(l), '23%', l.url))),
  row(picture('footer', ALT.footer, '100%')),
].join('\n');
await writeFile(here('../README.md'), readme);
console.log(`Wrote ${written.size} cards and README.md${data.sample ? ' with sample data' : ''}.`);
