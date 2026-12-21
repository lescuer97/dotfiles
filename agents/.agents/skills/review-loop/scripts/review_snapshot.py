"""Pin a comparison for read-only Pi reviewers. Run from the repository root."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile


def git(*args, index=None):
    env = dict(os.environ, GIT_OPTIONAL_LOCKS='0', GIT_LITERAL_PATHSPECS='1', GIT_NO_REPLACE_OBJECTS='1')
    if index:
        env['GIT_INDEX_FILE'] = str(index)
    return subprocess.check_output(['git', *args], env=env)


def rev(ref, kind='commit'):
    return git('rev-parse', '--verify', '--end-of-options', f'{ref}^{{{kind}}}').decode().strip()


def capture(target, paths):
    base, _, head = target.partition('...')
    if not base or '...' in head:
        raise ValueError('Expected BASE or BASE...HEAD')
    tip = rev(head or 'HEAD')
    start = rev(base)
    ancestors = git('merge-base', '--all', start, tip).decode().splitlines()
    if len(ancestors) != 1:
        raise ValueError('Ambiguous merge base')
    state = dict(target=target, base=start, head=tip, merge_base=ancestors[0],
                 tree=rev(tip, 'tree'), paths=paths, root=str(Path.cwd()))
    if paths is not None:
        if tip != rev('HEAD') or git('ls-files', '-u'):
            raise ValueError('Local snapshot requires matching HEAD and no conflicts')
        # Never stage into the real index. Include staged additions and their live contents.
        with tempfile.TemporaryDirectory() as tmp:
            idx = Path(tmp) / 'index'
            git('read-tree', git('write-tree').decode().strip(), index=idx)
            git('add', '-u', '--', '.', index=idx)
            for name in paths:
                p = Path(name)
                if p.is_absolute() or '..' in p.parts or not p.is_file() or p.is_symlink():
                    raise ValueError('Include only explicit repository-relative regular files')
                git('add', '--', name, index=idx)
            state.update(tree=git('write-tree', index=idx).decode().strip(),
                         index=git('write-tree').decode().strip(), branch=git('rev-parse', '--abbrev-ref', 'HEAD').decode().strip())
    return state


DIFF = ('diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none')


def blob_identity(oid):
    if not oid.strip('0'):
        return None
    digest = hashlib.sha256()
    size = 0
    with subprocess.Popen(['git', '--no-replace-objects', 'cat-file', 'blob', oid], stdout=subprocess.PIPE) as proc:
        for chunk in iter(lambda: proc.stdout.read(1024 * 1024), b''):
            digest.update(chunk)
            size += len(chunk)
        if proc.wait():
            raise ValueError(f'Cannot read snapshot blob {oid}')
    return dict(oid=oid, size=size, sha256=digest.hexdigest())


def file_manifest(state):
    # Use the captured trees, not mutable checkout bytes. A rename is two paths,
    # matching the orchestrator's scope and avoiding quoted patch filenames.
    trees = (state['merge_base'], state['tree'], '--')
    diff = (*DIFF, '--no-renames', '-z')
    stats = git(*diff, '--numstat', *trees).split(b'\0')[:-1]
    raw = git(*diff, '--raw', '--no-abbrev', *trees).split(b'\0')[:-1]
    if len(raw) != 2 * len(stats):
        raise ValueError('Incomplete change metadata')
    files = []
    for i, stat in enumerate(stats):
        added, removed, path = stat.split(b'\t', 2)
        old_mode, mode, old, new, status = raw[2*i][1:].decode('ascii').split()
        if path != raw[2*i+1] or status not in ('A', 'M', 'D') or any(
                m not in ('000000', '100644', '100755') for m in (old_mode, mode)):
            raise ValueError(f'Unsupported object or inconsistent change metadata: {path!r}')
        entry = dict(path=path.decode('utf-8'), change=status, binary=added == removed == b'-')
        if entry['binary']:
            entry.update(before=blob_identity(old), after=blob_identity(new))
        files.append(entry)
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', nargs='?', default='HEAD')
    parser.add_argument('--local', action='store_true')
    parser.add_argument('--manifest', action='store_true', help='Inventory regular files and hash binary blobs')
    parser.add_argument('--include', action='append', default=[])
    parser.add_argument('--check', type=Path, help='Revalidate an earlier snapshot directory')
    parser.add_argument('--since', type=Path, help='Show net changes since an earlier snapshot')
    a = parser.parse_args()
    if git('rev-parse', '--show-prefix').strip():
        parser.error('Run at repository root')
    if a.include and not a.local:
        parser.error('--include requires --local')
    if a.check or a.since:
        old = json.loads(((a.check or a.since) / 'snapshot.json').read_text())
        if a.check:
            current = capture(old['target'], old['paths'])
            if 'files' in old:
                current['files'] = file_manifest(current)
            if current != old:
                parser.error('Stale snapshot; review again')
            print('Snapshot matches')
            return
    state = capture(a.target, a.include if a.local else None)
    diff = DIFF
    if a.manifest:
        state['files'] = file_manifest(state)
        diff = (*DIFF, '--no-renames')
    tree = state['tree']
    patch = git(*diff, '--full-index', state['merge_base'], tree, '--')
    if not patch and not a.since:
        parser.error('Empty comparison; no review needed')
    out = Path(tempfile.mkdtemp(prefix='pi-review-')).resolve()
    if Path.cwd() in out.parents:
        out.rmdir()
        parser.error('Set TMPDIR outside the repository')
    (out / 'snapshot.json').write_text(json.dumps(state, indent=2))
    (out / 'changes.patch').write_bytes(patch)
    (out / 'commits.txt').write_bytes(git('log', '--oneline', state['base'] + '..' + state['head'], '--'))
    (out / 'numstat').write_bytes(git(*diff, '--numstat', state['merge_base'], tree, '--'))
    if a.since:
        (out / 'fixes.patch').write_bytes(git(*diff, old['tree'], tree, '--'))
        counts = git(*diff, '--numstat', old['tree'], tree, '--')
        (out / 'fixes.numstat').write_bytes(counts)
        rows = [line.split(b'\t', 2) for line in counts.splitlines() if not line.startswith(b'-')]
        print('Net textual lines:', sum(int(r[0]) for r in rows), 'added,', sum(int(r[1]) for r in rows), 'removed')
    print(out)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error))
