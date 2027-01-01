"""Offline publication checks; run from any directory with Node available."""
import ast
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
manifest = json.loads((ROOT / 'extension/manifest.json').read_text(encoding='utf-8'))
refs = [manifest['background']['service_worker'], manifest['action']['default_popup'], 'editor-bridge.js']
refs.extend((manifest.get('icons') or {}).values())
refs.extend((manifest.get('action', {}).get('default_icon') or {}).values())
for group in manifest['content_scripts']:
    refs.extend(group.get('js', []) + group.get('css', []))
for ref in refs:
    assert (ROOT / 'extension' / ref).is_file(), f'Missing extension file: {ref}'
for path in (ROOT / 'extension').glob('*.js'):
    subprocess.run(['node', '--check', str(path)], check=True)
for path in (ROOT / 'server').glob('*.mjs'):
    subprocess.run(['node', '--check', str(path)], check=True)
for folder in ('server', 'scripts', 'tools/dev_agent'):
    for path in (ROOT / folder).glob('*.py'):
        ast.parse(path.read_text(encoding='utf-8'), filename=str(path))
for nb_path in (ROOT / 'notebooks').glob('*.ipynb'):
    nb = json.loads(nb_path.read_text(encoding='utf-8'))
    for cell in nb.get('cells', []):
        if cell.get('cell_type') == 'code':
            compile(''.join(cell.get('source', [])), str(nb_path), 'exec', flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
assert f'version="{manifest["version"]}"' in (ROOT / 'server/main.py').read_text(encoding='utf-8')
assert f'DEFAULT_BACKEND_VERSION = "{manifest["version"]}"' in (ROOT / 'server/agentic_mcp.py').read_text(encoding='utf-8')
paths = [p for p in (ROOT / 'README.md', ROOT / 'CHANGELOG.md', ROOT / 'CONTRIBUTING.md', ROOT / 'SECURITY.md', ROOT / 'CODE_OF_CONDUCT.md', ROOT / 'AGENTS.md', ROOT / 'tools/dev_agent/README.md') if p.is_file()] + list((ROOT / 'docs').glob('*.md'))
for path in paths:
    if path.name == 'QA_REPORT.md':
        continue
    source = path.read_text(encoding='utf-8')
    assert not re.search(r'YOUR_USERNAME|your-username|INSERT EMAIL', source), path
    for link in re.findall(r'\]\(([^)]+)\)', source):
        if '://' in link or link.startswith(('#', 'mailto:')):
            continue
        target = link.split('#')[0]
        assert (path.parent / target).exists(), f'Broken link: {path.name}: {target}'
print('Manifest references, versions, JS/Python syntax, and local documentation file links passed.')
