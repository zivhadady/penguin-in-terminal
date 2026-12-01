// Loads tracks and lessons from YAML files in /content.
//
// content/<track>/track.yaml        track metadata + ordered lesson ids
// content/<track>/lessons/*.yaml    one file per lesson
import fs from 'node:fs/promises';
import path from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { marked } from 'marked';
import { validateVisual } from './visuals.js';

const ENVIRONMENTS = new Set(['basic', 'aws', 'k8s']);
const ID = /^[a-z0-9][a-z0-9-]{1,63}$/;

// Diagrams live in content/diagrams/<name>.svg and are embedded in markdown with
// ![Caption](diagram:name). They're inlined so they can follow the page theme.
const DIAGRAM_IMG = /<img src="diagram:([a-z0-9-]+)" alt="([^"]*)"\s*\/?>/g;

function makeMd(diagrams, file) {
  return (text) => {
    if (!text) return '';
    return marked.parse(String(text), { gfm: true }).replace(DIAGRAM_IMG, (_, name, alt) => {
      const svg = diagrams.get(name);
      if (!svg) throw new Error(`${file}: unknown diagram "${name}"`);
      return `<figure class="diagram" role="img" aria-label="${alt}">${svg}<figcaption>${alt}</figcaption></figure>`;
    });
  };
}

async function loadDiagrams(dir) {
  const diagrams = new Map();
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const f of files.filter((n) => n.endsWith('.svg'))) {
    const svg = await fs.readFile(path.join(dir, f), 'utf8');
    if (/<script|\son\w+=|javascript:/i.test(svg)) throw new Error(`diagram ${f} contains script`);
    diagrams.set(f.slice(0, -4), svg.replace(/<\?xml[^>]*>\s*/, '').trim());
  }
  return diagrams;
}

function validateLesson(lesson, file) {
  const fail = (msg) => {
    throw new Error(`${file}: ${msg}`);
  };
  if (!ID.test(lesson.id ?? '')) fail('missing or invalid id');
  if (!lesson.title) fail('missing title');
  if (!ENVIRONMENTS.has(lesson.environment ?? 'basic')) fail(`unknown environment ${lesson.environment}`);
  if (lesson.fresh !== undefined && typeof lesson.fresh !== 'boolean') fail('fresh must be true or false');
  if (!Array.isArray(lesson.steps) || lesson.steps.length === 0) fail('needs at least one step');
  lesson.steps.forEach((s, i) => {
    if (!s.title) fail(`step ${i + 1} has no title`);
    if (!s.check?.script) fail(`step ${i + 1} has no check.script`);
  });
  validateVisual(lesson.visual, file);
}

/** Pre-render all markdown once at startup (also catches broken diagram references). */
function render(lesson, md) {
  lesson.html = {
    intro: md(lesson.intro),
    wrapup: md(lesson.wrapup),
    steps: lesson.steps.map((s) => ({ body: md(s.body), hint: md(s.hint) })),
  };
}

export async function loadCatalog(contentDir) {
  const tracks = [];
  const lessons = new Map();
  const diagrams = await loadDiagrams(path.join(contentDir, 'diagrams'));

  const entries = await fs.readdir(contentDir, { withFileTypes: true });
  for (const dir of entries.filter((e) => e.isDirectory())) {
    const trackFile = path.join(contentDir, dir.name, 'track.yaml');
    let track;
    try {
      track = loadYaml(await fs.readFile(trackFile, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (!ID.test(track.id ?? '')) throw new Error(`${trackFile}: invalid id`);
    track.lessons ??= [];
    track.html = makeMd(diagrams, trackFile)(track.description);

    for (const lessonId of track.lessons) {
      const file = path.join(contentDir, dir.name, 'lessons', `${lessonId}.yaml`);
      const lesson = loadYaml(await fs.readFile(file, 'utf8'));
      validateLesson(lesson, file);
      if (lesson.id !== lessonId) throw new Error(`${file}: id must be "${lessonId}"`);
      if (lessons.has(lesson.id)) throw new Error(`duplicate lesson id ${lesson.id}`);
      lesson.track = track.id;
      lesson.environment ??= 'basic';
      render(lesson, makeMd(diagrams, file));
      lessons.set(lesson.id, lesson);
    }
    tracks.push(track);
  }
  tracks.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));

  let glossary = { operators: {}, special: {}, commands: {} };
  try {
    glossary = loadYaml(await fs.readFile(path.join(contentDir, 'glossary.yaml'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  return {
    tracks,
    lessons,
    glossary,
    /** Track list for the catalog page (no step details). */
    publicTracks() {
      return tracks.map((t) => ({
        id: t.id,
        title: t.title,
        tagline: t.tagline,
        description: t.html,
        color: t.color,
        status: t.status ?? 'available',
        lessons: t.lessons.map((id) => {
          const l = lessons.get(id);
          return { id, title: l.title, summary: l.summary, minutes: l.minutes, steps: l.steps.length };
        }),
      }));
    },
    /** Full lesson for the player. Check scripts and setup stay on the server. */
    publicLesson(id) {
      const l = lessons.get(id);
      if (!l) return null;
      const track = tracks.find((t) => t.id === l.track);
      const idx = track.lessons.indexOf(id);
      return {
        id: l.id,
        track: { id: track.id, title: track.title, color: track.color },
        title: l.title,
        summary: l.summary,
        minutes: l.minutes,
        environment: l.environment,
        intro: l.html.intro,
        concepts: l.concepts ?? [],
        visual: l.visual ? { type: l.visual.type, target: l.visual.repo ?? l.visual.path } : null,
        steps: l.steps.map((s, i) => ({
          title: s.title,
          body: l.html.steps[i].body,
          hint: l.html.steps[i].hint,
          solution: s.solution ?? null,
        })),
        wrapup: l.html.wrapup,
        next: track.lessons[idx + 1] ?? null,
        prev: track.lessons[idx - 1] ?? null,
      };
    },
  };
}
