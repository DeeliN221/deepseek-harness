"""Use the fixed plugin bundle built on home without reinstalling on NAS.

Both instances run with a bind mount that rewrites the home directory into `~/dsh/dmh`:
zzl maps `~/dsh/dmh` -> `~/dsh/dmh`, dmh maps `~/dsh/dmh` -> `~/dsh/dmh` (see `BindPaths` in
`dsh-native-dmh.service`). Every path here is therefore written as `~/dsh/dmh/...`, which is
correct inside either instance even though the host paths differ.
"""
import json
from pathlib import Path
import time

REGISTRY_PREFIX = '@deelin221/'

# The image template still declares dependencies that the 0.2.3 kernel cannot load or that no
# longer resolve. They are dropped after the template merge, so a start cannot put them back.
BUILTIN_EXCLUDED_DEPENDENCIES = frozenset({
    '@deepseek-ai/dsh-tool-session-query',   # 0.2.2-rc.1 is refused by the 0.2.3 kernel
    '@local/dsh-achievements',               # superseded by @deelin221/dsh-achievements
})

# The image template still declares these bundles next to the registry builds the profile uses.
BUILTIN_EXCLUDED_BUNDLES = frozenset({
    '@local/dsh-achievements',
})


def load_rules(path):
    """Return (excluded bundles, excluded dependencies) from the operator rules file."""
    bundles = set(BUILTIN_EXCLUDED_BUNDLES)
    dependencies = set(BUILTIN_EXCLUDED_DEPENDENCIES)
    if not Path(path).is_file():
        return bundles, dependencies
    try:
        rules = json.loads(Path(path).read_text())
    except Exception:
        return bundles, dependencies
    bundles |= set(rules.get('bundles', []))
    dependencies |= set(rules.get('dependencies', []))
    return bundles, dependencies


def registry_mirrors(bundles):
    """Map a bare plugin name to the `@deelin221` build that already is a bundle source."""
    return {
        name.rsplit('/', 1)[-1]: name
        for name in bundles
        if name.startswith(REGISTRY_PREFIX)
    }


def drop_duplicate_bundles(bundles):
    """Remove a bare bundle while the same plugin is selected from the registry."""
    mirrors = registry_mirrors(bundles)
    kept, dropped = [], []
    for name in bundles:
        if name.startswith(REGISTRY_PREFIX) or name.startswith('@deepseek-ai/'):
            kept.append(name)
            continue
        mirror = mirrors.get(name.rsplit('/', 1)[-1])
        if mirror and mirror != name:
            dropped.append(name)
            continue
        kept.append(name)
    return kept, dropped


def drop_duplicate_sources(bundles, dependencies):
    """Enforce one source per plugin: a bare duplicate loses to the registry build.

    The template re-declares bare names (`dsh-plantuml`, `dsh-magpie-connector`, ...) that the
    profile now takes from `@deelin221`. A declaration is only dropped while its registry mirror
    is the bundle source, so an operator who really wants the bare build keeps it by selecting
    that build in `dsh.profile.bundles`.
    """
    mirrors = registry_mirrors(bundles)
    kept, dropped = {}, []
    for name, spec in dependencies.items():
        if name.startswith(REGISTRY_PREFIX) or name.startswith('@deepseek-ai/'):
            kept[name] = spec
            continue
        mirror = mirrors.get(name.rsplit('/', 1)[-1])
        if mirror and mirror != name:
            dropped.append(name)
            continue
        kept[name] = spec
    return kept, dropped


def merge_manifest(template, current, independent, rules):
    """Compose the profile manifest from the template, the profile and the permanent rules."""
    excluded_bundles, excluded_dependencies = rules
    package = json.loads(json.dumps(template))
    dependencies = dict(package.get('dependencies', {}))
    bundles = list(package.get('dsh', {}).get('profile', {}).get('bundles', []))
    if current is not None:
        if independent:
            dependencies = {**dependencies, **current.get('dependencies', {})}
        else:
            dependencies = {**current.get('dependencies', {}), **dependencies}
        for bundle in current.get('dsh', {}).get('profile', {}).get('bundles', []):
            if bundle not in bundles:
                bundles.append(bundle)
    # The image forces these local builds; keep an operator-managed declaration instead.
    for name in ('dsh-sentinel', '@local/dsh-achievements', '@local/dsh-supervisor'):
        if independent and name in dependencies:
            continue
        dependencies[name] = 'file:/home/xbugs/dsh/users/dmh/harness/app/sources/' + name.rsplit('/', 1)[-1]
    bundles = [item for item in bundles if item not in excluded_bundles]
    bundles, dropped_bundles = drop_duplicate_bundles(bundles)
    dependencies = {
        key: value for key, value in dependencies.items() if key not in excluded_dependencies
    }
    dependencies, dropped = drop_duplicate_sources(bundles, dependencies)
    package['dependencies'] = dependencies
    package.setdefault('dsh', {}).setdefault('profile', {})['bundles'] = bundles
    return package, list(dict.fromkeys(dropped_bundles + dropped))


def seed_profile():
    template = Path('/home/xbugs/dsh/users/dmh/harness/app/profile-template')
    if not (template / 'node_modules').is_dir():
        return  # Temporary runtime used only for pre-deployment checks.
    profile = Path('/home/xbugs/dsh/users/dmh/harness/profiles/web')
    profile.mkdir(parents=True, exist_ok=True)
    modules = profile / 'node_modules'
    expected = template / 'node_modules'
    # 运维声明该 profile 已自带 node_modules（独立 pnpm 安装）时，不再把目录换回模板的符号链接，
    # 也不再让模板的同名依赖覆盖 profile 里已有的声明；模板只补缺。
    independent = (profile / '.independent-node-modules').is_file()
    if not independent and not (modules.is_symlink() and modules.resolve() == expected.resolve()):
        if modules.exists() or modules.is_symlink():
            modules.rename(profile / ('node_modules.before-image-' + str(time.time_ns())))
        modules.symlink_to(expected, target_is_directory=True)
    template_manifest = json.loads((template / 'package.json').read_text())
    current_path = profile / 'package.json'
    current = json.loads(current_path.read_text()) if current_path.exists() else None
    package, dropped = merge_manifest(
        template_manifest, current, independent, load_rules('/home/xbugs/dsh/users/dmh/harness/bundle-excludes.json')
    )
    # Preserve only the explicitly selected persistent release's dependency declarations.
    links_file = Path('/home/xbugs/dsh/users/dmh/harness/plugin-links.json')
    if links_file.is_file():
        links = json.loads(links_file.read_text())
        selected = links.get('@deepseek-ai/dsh')
        if isinstance(selected, str) and selected.startswith('/home/xbugs/dsh/users/dmh/harness/runtime/'):
            selected_modules = str(Path(selected).parent.parent) + '/'
            for name, target in links.items():
                if name in package['dependencies'] and isinstance(target, str) and target.startswith(selected_modules):
                    package['dependencies'][name] = 'link:' + target
    (profile / 'package.json').write_text(json.dumps(package, indent=2) + '\n')
    return dropped
