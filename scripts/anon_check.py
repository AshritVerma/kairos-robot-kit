#!/usr/bin/env python3
"""Check that the repository is safe to share for double-blind review.

Generic checks (always on): e-mail addresses, home-directory paths, API keys and
private keys, links to hosted documents, deployments and code-host accounts,
local hostnames, and any other link to review by hand. Binary files (images,
PDFs, documents) are listed for a look at their metadata and content.

Private terms (names, institutions, project and course names) are kept OUT of
the repository, in a file of one term per line, found in this order: --terms,
the KAIROS_ANON_TERMS environment variable, `git config kairos.anonTerms`, a
git-ignored .anon-terms.txt at the repository root, ~/.config/kairos/anon-terms.txt. A plain term matches case-insensitively as a whole word; a line
written /like this/ is a regular expression (also case-insensitive; use (?-i:...)
for a case-sensitive part). Lines starting with # are comments.

    python scripts/anon_check.py --terms ~/private/anon-terms.txt
    python scripts/anon_check.py --staged     # what `git commit` is about to record

`scripts/install-hooks.sh` runs the staged check before every commit.
Exits with 1 if anything is found.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKIP_DIRS = {".git", "node_modules", "dist-server", "data", "__pycache__", ".pytest_cache", ".venv", "logs"}
BINARY_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".docx", ".pptx", ".xlsx", ".mp3", ".wav",
               ".mp4", ".mov", ".zip", ".tgz", ".gz"}
LOCKFILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "uv.lock"}
TEXT_LIMIT = 5_000_000

ALLOWED_HOSTS = {
    "127.0.0.1", "localhost", "example.com", "example.org",
    "api.anthropic.com", "api.openai.com", "api.elevenlabs.io", "api.assemblyai.com", "streaming.assemblyai.com",
    "registry.npmjs.org", "nodejs.org", "pypi.org", "www.w3.org", "json-schema.org",
    "www.assemblyai.com",  # the speech-recognition vendor's public docs, cited in code comments
}
# Where apps get deployed. Each name is written in two pieces, so that this file passes a
# private-terms list that names the provider you deploy on.
DEPLOYMENT_HOSTS = "|".join((
    "rail" r"way\.app", "on" r"render\.com", "ver" r"cel\.app", "fl" r"y\.dev", "hero" r"kuapp\.com", "net" r"lify\.app",
))
GENERIC = [
    # Addresses at the domains reserved for documentation (example.com and so on) are left alone.
    ("e-mail address", re.compile(r"\b[\w.+-]+@(?!(?:[\w-]+\.)*example\.(?:com|org|net|edu)\b)[\w-]+(?:\.[\w-]+)*"
                                  r"\.(?:edu|com|org|net|io|ai|dev|ac\.\w+|de|fr|uk|ch|se)\b", re.I)),
    ("home-directory path", re.compile(r"(?:/Users/|/home/)(?!(?:runner|user|you|name|node|app)\b)[A-Za-z0-9._-]+"
                                       r"|[A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+")),
    ("Anthropic key", re.compile(r"sk-ant-[A-Za-z0-9_-]{10,}")),
    ("OpenAI-style key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}")),
    ("AWS key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("private key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("hosted document", re.compile(r"https?://(?:drive|docs)\.google\.com/\S+|https?://\S*(?:dropbox\.com|notion\.so|box\.com|overleaf\.com)/\S*", re.I)),
    ("deployment URL", re.compile(rf"https?://[\w.-]+\.(?:{DEPLOYMENT_HOSTS})\S*", re.I)),
    ("code-host account link", re.compile(r"https?://(?:www\.)?(?:github|gitlab|bitbucket)\.(?:com|org)/[\w.-]+", re.I)),
    ("local hostname", re.compile(r"\b[a-z0-9]+(?:-[a-z0-9]+)+\.local\b", re.I)),
]
URL_RE = re.compile(r"https?://([\w.-]+)[^\s\"'`)<>]*")


def repo_files() -> list[Path]:
    """Files git would commit (tracked plus untracked, minus ignored); every file if git isn't set up."""
    try:
        out = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=ROOT, capture_output=True,
                             text=True, check=True).stdout
        files = [ROOT / line for line in out.splitlines() if line]
    except (OSError, subprocess.CalledProcessError):
        files = [p for p in ROOT.rglob("*") if p.is_file()]
    return sorted(p for p in files if p.is_file() and not (set(p.relative_to(ROOT).parts) & SKIP_DIRS))


def staged_items() -> list[tuple[str, bytes]]:
    """(path, staged content) for every file added, copied, modified or renamed in the index."""
    names = subprocess.run(["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], cwd=ROOT,
                           capture_output=True, check=True).stdout.decode("utf-8", "replace").split("\0")
    items = []
    for name in filter(None, names):
        if set(Path(name).parts) & SKIP_DIRS:
            continue
        blob = subprocess.run(["git", "show", f":{name}"], cwd=ROOT, capture_output=True).stdout
        items.append((name, blob))
    return items


def worktree_items() -> list[tuple[str, bytes | None]]:
    """(path, content) for the files git would commit; content None for files too large to scan."""
    out = []
    for f in repo_files():
        rel = str(f.relative_to(ROOT))
        out.append((rel, None if f.stat().st_size > TEXT_LIMIT else f.read_bytes()))
    return out


def load_terms(path: str | None) -> tuple[str | None, list[tuple[str, re.Pattern]]]:
    from_git = None
    try:
        from_git = subprocess.run(["git", "config", "--get", "kairos.anonTerms"], cwd=ROOT, capture_output=True,
                                  text=True).stdout.strip() or None
    except OSError:
        pass
    for candidate in (path, os.environ.get("KAIROS_ANON_TERMS"), from_git, str(ROOT / ".anon-terms.txt"),
                      str(Path.home() / ".config" / "kairos" / "anon-terms.txt")):
        if not candidate:
            continue
        p = Path(candidate).expanduser()
        if not p.is_file():
            if candidate == path:
                sys.exit(f"terms file not found: {path}")
            continue
        terms = []
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.split("  #", 1)[0].strip()
            if not line or line.startswith("#"):
                continue
            if len(line) > 2 and line.startswith("/") and line.endswith("/"):
                terms.append((line, re.compile(line[1:-1], re.I)))
            else:
                terms.append((line, re.compile(rf"(?<!\w){re.escape(line)}(?!\w)", re.I)))
        return str(p), terms
    return None, []


def allowed(host: str) -> bool:
    return any(host == h or host.endswith("." + h) for h in ALLOWED_HOSTS)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--terms", help="file of private terms (one per line, or /regex/)")
    ap.add_argument("--staged", action="store_true", help="check the staged versions of the files about to be committed")
    args = ap.parse_args(argv)
    terms_file, terms = load_terms(args.terms)
    me = str(Path(__file__).resolve().relative_to(ROOT))
    hits: list[str] = []
    binaries: list[str] = []
    files = staged_items() if args.staged else worktree_items()
    for rel, blob in files:
        name = Path(rel).name
        for label, rx in terms:
            if rx.search(rel):
                hits.append(f"{rel}: file name matches private term {label}")
        if Path(rel).suffix.lower() in BINARY_EXTS:
            binaries.append(rel)
            continue
        if blob is None or len(blob) > TEXT_LIMIT:
            binaries.append(f"{rel} (over {TEXT_LIMIT // 1_000_000} MB, not scanned)")
            continue
        try:
            text = blob.decode("utf-8")
        except UnicodeDecodeError:
            binaries.append(rel)
            continue
        lock = name in LOCKFILES
        own = rel == me
        for n, line in enumerate(text.splitlines(), 1):
            if not own:
                found_generic = False
                for label, rx in GENERIC:
                    if lock and label == "code-host account link":
                        continue
                    for m in rx.finditer(line):
                        hits.append(f"{rel}:{n}: {label}: {m.group(0)[:90]}")
                        found_generic = True
                if not lock and not found_generic:
                    for m in URL_RE.finditer(line):
                        host = m.group(1).lower().rstrip(".")
                        if not allowed(host):
                            hits.append(f"{rel}:{n}: link to check: {m.group(0)[:90]}")
            for label, rx in terms:
                if rx.search(line):
                    hits.append(f"{rel}:{n}: private term {label}")
    print(f"Checked {len(files)} {'staged ' if args.staged else ''}files: {len(GENERIC)} generic checks, {len(terms)} private terms"
          + (f" (from {terms_file})." if terms_file else "."))
    if not terms:
        print("No private-terms file found: list names, institutions and project names in a file outside the "
              "repository and pass --terms (or set KAIROS_ANON_TERMS, or `git config kairos.anonTerms PATH`).")
    if binaries:
        print("Binary files to check by hand (metadata, faces, logos, names on screen):")
        for b in binaries:
            print(f"  {b}")
    if hits:
        print(f"\n{len(hits)} finding(s):")
        for h in hits:
            print(f"  {h}")
        return 1
    print("No findings.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
