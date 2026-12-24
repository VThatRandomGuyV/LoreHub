/**
 * Whether an exported page can start the game, as far as reading it shows (docs/builds.md, "Godot
 * for the Web"). The rules are what Godot documents for a custom HTML shell: the page includes
 * Godot's script ($GODOT_URL) as a script element, has the export's settings ($GODOT_CONFIG), and
 * creates and starts the engine. Only what a browser would run counts: nothing in a comment, a
 * template or a string does. The page is read here, never run.
 */
import { parse, type DefaultTreeAdapterTypes } from "parse5";

/** The types of a script that a browser runs; any other holds data. */
const CLASSIC = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script)?$/i;
/** JavaScript's strings (the group), and its escapes and comments, each as a whole. */
const TOKENS = /("(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'|`(?:\\[^]|[^`\\])*`)|\\[^]|(?:\/\/|<!--).*|\/\*[^]*?\*\//g;

/** What keeps the page from starting the game exported beside it as `index.*`, or null. */
export function wrongPage(html: string): string | null {
  let loads = false, code = "", data = "";
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if ("childNodes" in node) nodes.push(...node.childNodes); // the content of a template is not among them
    if (!("attrs" in node)) continue;
    const { attrs, tagName, childNodes } = node;
    if (tagName !== "script") {
      for (const { name, value } of attrs) if (name.startsWith("on")) code += `${value}\n`; // onclick="engine.startGame()"
      continue;
    }
    const src = attrs.find(a => a.name === "src")?.value.trim(), type = attrs.find(a => a.name === "type")?.value.trim() ?? "";
    const text = childNodes.map(c => ("value" in c ? c.value : "")).join("");
    if (src !== undefined) loads ||= CLASSIC.test(type) && /^(?:\.?\/)?index\.js(?:[?#]|$)/.test(src);
    else if (CLASSIC.test(type) || type.toLowerCase() === "module") code += `${text}\n`;
    else data += `${text}\n`; // the settings may be JSON of their own
  }
  const scripts = code.replace(TOKENS, (_, string?: string) => (string === undefined ? " " : `""`));
  const texts = `${code}${data}`.replace(TOKENS, (_, string?: string) => string ?? " ");
  if (!loads) return "does not load Godot's script (index.js)";
  if (!/["'`](?:\.?\/)?index(?:\.\w+)?["'`]/.test(texts)) return "does not have the settings of this export";
  return /\bnew\s+(?:window\s*\.\s*)?Engine\b/.test(scripts) && /\.\s*start(?:Game)?\b/.test(scripts) ? null : "loads Godot's script, but never starts the game";
}
