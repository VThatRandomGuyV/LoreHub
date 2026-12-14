# G1.5 PR 1, D1: libyaml (PyYAML CSafeLoader) decodes the synthetic inputs of
# packages/unity-diff/test/g15-parser.test.ts; its output is recorded there as expected strings.
# Not a runtime dependency. Run: python scripts/g15/d1-libyaml-oracle.py (needs PyYAML with libyaml).
# libyaml applies %TAG to one document only, so it is repeated before each later document.
import json, yaml
L = yaml.CSafeLoader
L.add_multi_constructor("tag:unity3d.com,2011:", lambda loader, suffix, node: loader.construct_mapping(node, deep=True))
HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n"
def doc(body, n=1): return f"--- !u!114 &{n}\nMonoBehaviour:\n{body}"
cases = {
  "single-one-blank": doc("  m_text: 'Line one\n\n'\n  next: 1\n"),
  "double-one-blank": doc("  m_text: \"Line one\n\n\"\n  next: 1\n"),
  "single-three-blanks": doc("  m_text: 'Line one\n\n\n\n'\n  next: 1\n"),
  "single-no-blank": doc("  m_text: 'Line one\n'\n  next: 1\n"),
  "two-lines-then-newline": doc("  m_text: 'Line one\n\n    Line two\n\n'\n  next: 1\n"),
  "escaped-quote-inside": doc("  m_text: 'It''s\n\n'\n  next: 1\n"),
  "double-escape-before": doc("  m_text: \"Tab\\there\n\n\"\n  next: 1\n"),
  "next-document": doc("  m_text: 'Line one\n\n'\n") + doc("  m_Name: B\n", 2),
  "sequence-item": doc("  list:\n  - 'Line one\n\n'\n  - y\n"),
  "flow-terminator": doc("  m: {a: 'Line one\n\n', b: 1}\n"),
  "trailing-spaces": doc("  m_text: 'Line one\n\n'   \n  next: 1\n"),
}
out = {}
for name, body in cases.items():
    for eol in ("\n", "\r\n"):
        text = (HEAD + body.replace("\n--- !u!", "\n...\n" + HEAD + "--- !u!")).replace("\n", eol)
        docs = list(yaml.load_all(text, Loader=L))
        out[name + ("" if eol == "\n" else "-crlf")] = docs
assert yaml.__with_libyaml__
print(json.dumps(out, indent=1))
