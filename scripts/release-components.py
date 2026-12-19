"""Read-only component evidence for a Praxis workspace on Alpha."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys

APP = Path('/srv/praxis-app/current')
CONTROL = Path('/srv/praxis-control/current')
CONFIG = Path('/etc/praxis-updater/config.json')
SERVICES = {
    'praxis-code': 'src/code/server.js',
    'praxis-probe': 'src/server.js',
    'praxis-claude-facade': 'src/claude-facade/server.js',
    'praxis-git': 'src/git/server.js',
}
HELPERS = {
    'deploy/deploy-discord.py': 'praxis-deploy-discord',
    'deploy/deploy-project.py': 'praxis-deploy-project',
    'deploy/praxis-updater.py': 'praxis-updater',
    'deploy/praxis_updater_host.py': 'praxis_updater_host.py',
}
PACKAGES = {'package.json', 'package-lock.json', 'npm-shrinkwrap.json'}
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C'}


def digest(path):
    if path.is_symlink() or not path.is_file():
        return None
    return hashlib.sha256(path.read_bytes()).hexdigest()


def installed_policy(control):
    protected = json.loads(CONFIG.read_text())['protectedFiles']
    name = 'deploy/control_closure.py'
    path = control / name
    if not protected.get(name) or digest(path) != protected[name]:
        raise ValueError('Cannot verify the installed control parser')
    # Never import Python/JS from the candidate. The installed parser walks
    # JS module specifiers without evaluating the modules.
    spec = importlib.util.spec_from_file_location('installed_control_graph', path)
    graph = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(graph)
    return graph, protected


def source_manifest(app, root):
    # Use the running release's workspace rules, including ignored files.
    code = """
    const {manifest}=await import(process.argv[1]);
    const {entries,revision}=manifest(process.argv[2]);
    if(Object.values(entries).some(x=>x.kind!=='file')) process.exit(2);
    process.stdout.write(JSON.stringify({entries,revision}));
    """
    return json.loads(subprocess.check_output(
        ['/usr/bin/node', '--input-type=module', '-e', code,
         (app / 'src/code/paths.js').as_uri(), str(root)],
        env=ENV, timeout=20, stderr=subprocess.DEVNULL))


def service(name, entry, root):
    def main_pid():
        return int(subprocess.check_output(
            ['/usr/bin/systemctl', 'show', name + '.service', '-p', 'MainPID', '--value'],
            env=ENV, timeout=3, stderr=subprocess.DEVNULL))
    try:
        pid = main_pid()
        if pid <= 0:
            return 'inactive'
        proc = Path('/proc') / str(pid)
        targets = [proc]
        if name == 'praxis-git':  # flock may hold the service's main PID.
            targets += [Path('/proc') / child for child in
                        (proc / 'task' / str(pid) / 'children').read_text().split()]
        for target in targets:
            args = (target / 'cmdline').read_bytes().split(b'\0')
            if len(args) < 2 or Path(os.fsdecode(args[0])).name != 'node':
                continue
            cwd = (target / 'cwd').resolve(strict=True)
            if (cwd / os.fsdecode(args[1])).resolve(strict=True) != root / entry:
                continue
            if main_pid() != pid:
                return 'unknown'
            return 'matches' if cwd == root else 'different'
        return 'unconfirmed'
    except (ValueError, OSError, subprocess.SubprocessError):
        return 'unknown'


def summary(paths):
    return {'count': len(paths), 'paths': sorted(paths)[:12]}


def differences(left, right):
    return {p for p in left.keys() | right.keys() if left.get(p) != right.get(p)}


def classify(candidate, active, control, graphs, fixed):
    changed = differences(candidate, active)
    # Track both newly loaded and removed imports even when bytes agree.
    components = {}
    relevant = set(fixed)
    dependency_changes = set()
    for name, (installed, previous, proposed) in graphs.items():
        relevant.update(installed | previous | proposed)
        dependency_changes.update(proposed ^ previous)
        components[name] = {
            'candidateChanges': summary((changed & (installed | previous | proposed)) | (proposed ^ previous)),
            'differentFromInstalled': summary((differences(candidate, control) & (installed | proposed)) |
                                              (installed ^ proposed)),
        }
    drift = differences(candidate, control) & relevant
    return {
        'sourceDeltaFromApp': summary(changed),
        'controlReview': summary((changed & relevant) | dependency_changes),
        'existingControlDifferences': summary((differences(active, control) & relevant) - changed),
        'candidateDiffersFromControl': summary(drift),
        'controlServices': components,
    }


def verdict(report, expected):
    if any(v != 'matches' for v in report['processes'].values()) or any(
            v != 'matches' for v in report['installedHelpers'].values()) or report['policyDrift']['count']:
        return 'installation_unconfirmed'
    if expected is not None:
        if expected != report['appCommit'] or not report['workspaceMatchesApp']:
            return 'app_mismatch'
        if report['candidateDiffersFromControl']['count']:
            return 'app_matches_control_differs'
        return 'checked_components_match'
    if report['controlReview']['count']:
        return 'review_control_changes'
    return 'no_new_control_changes_detected'


def inspect(candidate, expected):
    app, control = APP.resolve(strict=True), CONTROL.resolve(strict=True)
    app_meta = json.loads((app / 'release.json').read_text())
    control_meta = json.loads((control / 'release.json').read_text())
    graph, protected = installed_policy(control)
    source = source_manifest(app, candidate)
    active = source_manifest(app, app)['entries']
    installed = source_manifest(app, control)['entries']
    for tree in (active, installed):
        for generated in ('coding-tools.json', 'release.json'):
            tree.pop(generated, None)
    graphs = {name: tuple(graph.control_closure(root, [entry]) for root in (control, app, candidate))
              for name, entry in SERVICES.items() if name != 'praxis-code'}
    fixed = set(graph.OWNER_COMPONENTS) | PACKAGES | set(HELPERS) | {'deploy/approved-tool-changes.json'}
    fixed.update(p for p in protected if not p.startswith('src/'))
    report = classify(source['entries'], active, installed, graphs, fixed)
    report.update(
        appRelease=app.name, appCommit=app_meta['sourceCommit'], controlCommit=control_meta['sourceCommit'],
        expectedAppCommit=expected, workspaceDigest=source['revision'],
        workspaceMatchesApp=source['revision'] == app_meta['sourceDigest'] and source['entries'] == active,
        processes={n: service(n, entry, app if n == 'praxis-code' else control)
                   for n, entry in SERVICES.items()},
        policyDrift=summary({p for p, sha in protected.items() if digest(control / p) != sha}),
        installedHelpers={name: 'matches' if installed.get(path, {}).get('sha256') and
                          digest(Path('/usr/local/libexec') / name) == installed[path]['sha256']
                          else 'different_or_missing' for path, name in HELPERS.items()},
        scope='App activation switches coding and its manifest only. Control changes need separate owner review. Process evidence is cwd and entry point, not behavioral verification. Check the release receipt for health.')
    if source_manifest(app, candidate)['revision'] != source['revision']:
        raise RuntimeError('Workspace changed while observing')
    if (APP.resolve(strict=True), CONTROL.resolve(strict=True)) != (app, control):
        raise RuntimeError('Release changed while observing')
    report['outcome'] = verdict(report, expected)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', metavar='FULL_APP_COMMIT')
    args = parser.parse_args()
    if args.verify is not None and not re.fullmatch('[0-9a-f]{40}', args.verify):
        parser.error('expected a full lowercase Git commit')
    try:
        result = inspect(Path.cwd(), args.verify)
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps({'outcome': 'unknown', 'error': type(error).__name__,
                          'next': 'Check installed policy, service access, static imports and source integrity. Do not assume a complete rollout.'}))
        return 2
    print(json.dumps(result, sort_keys=True))
    if result['outcome'] in ('installation_unconfirmed', 'app_mismatch'):
        return 2
    return 1 if result['outcome'] in ('review_control_changes', 'app_matches_control_differs') else 0


if __name__ == '__main__':
    sys.dont_write_bytecode = True
    sys.exit(main())
