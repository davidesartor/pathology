"""Build the two single-file pages from src/.

    python build.py            write slide-viewer.html and slide-annotator.html
    python build.py --check    fail if those files are not what src/ builds

Each page is src/<page>/page.html with two directives filled in:

    {{include name}}   the text of src/<page>/name, else src/core/name (which may hold directives itself)
    {{bundle name}}    the ES module src/<page>/name and all it imports, as one classic script

A bundle is its modules one after another, each after the modules it imports, with the import lines and
export keywords taken out: they share one scope, as the pages' scripts always have, so a page still works
opened from a file, where browsers refuse to load modules. Modules therefore keep to
`import {a, b} from "./file.js";` on one line and to exports of named top-level declarations,
and no two modules may declare the same top-level name.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).parent
SRC = ROOT / "src"
PAGES = {"viewer": "slide-viewer.html", "annotator": "slide-annotator.html"}

IMPORT = re.compile(r'^import \{([^}]*)\} from "([^"]+)";\s*$')
DECLARATION = re.compile(r"^(export )?(?:async )?(?:function\*?|const|let|class) ([\w$]+)")
DIRECTIVE = re.compile(r"\{\{(include|bundle) ([\w./-]+)\}\}")


def bundle(entry: Path) -> str:
    ordered: list[Path] = []
    exports: dict[Path, set[str]] = {}
    bodies: dict[Path, str] = {}
    imports: dict[Path, list[tuple[Path, list[str]]]] = {}

    def load(path: Path):
        if path in bodies:
            return
        bodies[path] = ""  # marks it as visited, so import cycles end
        lines, exports[path], imports[path] = [], set(), []
        for line in path.read_text().splitlines():
            if line.startswith("import "):
                match = IMPORT.match(line)
                if not match:
                    sys.exit(f"{path.relative_to(SRC)}: cannot read this import: {line}")
                names = [name.strip() for name in match[1].split(",") if name.strip()]
                imports[path].append(((path.parent / match[2]).resolve(), names))
                continue
            declaration = DECLARATION.match(line)
            if declaration and declaration[1]:
                exports[path].add(declaration[2])
                line = line.removeprefix("export ")
            elif line.startswith("export "):
                sys.exit(f"{path.relative_to(SRC)}: only named declarations can be exported: {line}")
            lines.append(line)
        for imported, _ in imports[path]:
            if not imported.exists():
                sys.exit(f"{path.relative_to(SRC)}: imports {imported.name}, which does not exist")
            load(imported)
        bodies[path] = "\n".join(lines).strip("\n")
        ordered.append(path)

    load(entry.resolve())
    declared: dict[str, Path] = {}
    for path in ordered:
        for imported, names in imports[path]:
            for name in names:
                if name not in exports[imported]:
                    sys.exit(f"{path.relative_to(SRC)}: {imported.relative_to(SRC)} does not export {name}")
        for line in bodies[path].splitlines():
            declaration = DECLARATION.match(line)
            if not declaration:
                continue
            if declaration[2] in declared:
                sys.exit(f"{declaration[2]} is declared in both {declared[declaration[2]].relative_to(SRC)} and {path.relative_to(SRC)}")
            declared[declaration[2]] = path
    return "\n\n".join(f"// ---- {path.relative_to(SRC)} ----\n{bodies[path]}" for path in ordered)


def build(page: str) -> str:
    def fill(text: str) -> str:
        def directive(match: re.Match) -> str:
            kind, name = match.groups()
            if kind == "bundle":
                return bundle(SRC / page / name)
            path = next((folder / name for folder in (SRC / page, SRC / "core") if (folder / name).exists()), None)
            if path is None:
                sys.exit(f"{page}: nothing to include as {name}")
            return fill(path.read_text().rstrip("\n"))
        return DIRECTIVE.sub(directive, text)
    return fill((SRC / page / "page.html").read_text())


if __name__ == "__main__":
    stale = []
    for page, output in PAGES.items():
        html = build(page)
        if "--check" not in sys.argv:
            (ROOT / output).write_text(html)
        elif (ROOT / output).read_text() != html:
            stale.append(output)
    if stale:
        sys.exit(f"{', '.join(stale)} not built from src/: run python build.py")
