"""Build an app of this repository (Base Player, xDrive Off) in the unprivileged MGU Store sandbox.

Only the pinned public kit is downloaded; the local donor SDK comes from
the Store. The separately installed native runtime is not downloaded.
"""
import argparse
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
import tempfile
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'airplay/tools'))
from sdk_integration import configure_kit

ROOT = Path(__file__).resolve().parents[1]
# The public kit each app is built against: (commit, sha256 of its codeload archive).
# xdrive_off needs the newer kit (diag replyTo, the vehicle 'condition' signal).
KITS = {
    'base_player': ('9b5e9cf8a49399939d51d3458fb29b6a3cec8346', '153634148de77dfa88b21a3c7d9c1afd6d27ad528f932f79f98666e02dfeb150'),
    'xdrive_off': ('5389accf3041b6f1cee17fb6a443a006b39b298b', '6a14ae8871ff6109dba01e00aeb3445423cba185d01f83eb2352059768756fe9'),
}
KIT_COMMIT, KIT_SHA256 = KITS['base_player']
KIT_URL = 'https://codeload.github.com/cauliflowermossgrape/idrive7-apps/tar.gz/'
ARCHIVE_LIMIT = 64 * 1024 * 1024
TREE_LIMIT = 32 * 1024 * 1024


def kit_archive(destination, commit=KIT_COMMIT, sha256=KIT_SHA256):
    local = os.environ.get('MGU_KIT_ARCHIVE')  # Optional offline fixture; same mandatory hash.
    source = open(local, 'rb') if local else urllib.request.urlopen(KIT_URL + commit, timeout=40)
    total = 0
    digest = hashlib.sha256()
    with source, destination.open('xb') as output:
        while True:
            chunk = source.read(128 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > ARCHIVE_LIMIT:
                raise RuntimeError('Public kit archive exceeds build budget')
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != sha256:
        raise RuntimeError('Public kit archive checksum differs; refusing to execute it')


def extract_kit(archive, destination, commit=KIT_COMMIT):
    prefix = 'idrive7-apps-' + commit + '/'
    size = count = 0
    with tarfile.open(archive, 'r:gz') as package:
        for member in package:
            if not member.name.startswith(prefix):
                continue
            name = member.name[len(prefix):]
            if not (name.startswith('kit/') or name == 'LICENSE'):
                continue
            parts = PurePosixPath(name)
            if parts.is_absolute() or '..' in parts.parts or chr(92) in name:
                raise RuntimeError('Unsafe public kit path')
            if member.isdir():
                continue
            if not member.isfile() or member.size > 16 * 1024 * 1024:
                raise RuntimeError('Unsupported public kit entry')
            size += member.size
            count += 1
            if size > TREE_LIMIT or count > 4096:
                raise RuntimeError('Public kit exceeds build budget')
            target = destination.joinpath(*parts.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(member) as source, target.open('xb') as output:
                shutil.copyfileobj(source, output, 128 * 1024)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--source', required=True)
    parser.add_argument('--release-package', action='store_true', help='Build without a donor and omit oap-sdk; the Store supplies it on install')
    args = parser.parse_args()
    if hasattr(os, 'geteuid') and os.geteuid() == 0:
        raise SystemExit('Run the Store build as an unprivileged user')
    if args.app not in KITS:
        raise SystemExit('Unknown app: ' + args.app)
    commit, sha256 = KITS[args.app]
    if not re.fullmatch(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)', args.version):
        raise SystemExit('Invalid app version')
    source_path = ROOT / args.source
    source = source_path.resolve()
    if source_path.is_symlink() or source.parent != ROOT / 'apps':
        raise SystemExit('Expected an app folder inside apps/')
    spec = json.loads((source / 'app.json').read_text(encoding='utf8'))
    if spec.get('id') != args.app or spec.get('version') != args.version:
        raise SystemExit('Store identity differs from app.json')
    sdk = ROOT / 'oap-sdk'
    if not args.release_package and not all((sdk / name).is_file() for name in ['index.js', 'package.json']):
        raise SystemExit('MGU Store must supply the local donor SDK with build.sdk')
    if not os.environ.get('MGU_OUT'):
        raise SystemExit('MGU_OUT must name the Store output folder')
    output = Path(os.environ['MGU_OUT']).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise SystemExit('MGU_OUT must be empty')
    with tempfile.TemporaryDirectory(prefix='bmw-airplay-store-') as temporary:
        work = Path(temporary)
        if args.release_package:
            sdk = work / 'sdk-placeholder'
            sdk.mkdir()
            (sdk / 'index.js').write_text('/* Build placeholder; never shipped. */\n', encoding='utf8')
            (sdk / 'package.json').write_text('{"name":"oap-sdk","version":"0.0.0"}\n', encoding='utf8')
        archive = work / 'kit.tar.gz'
        kit_archive(archive, commit, sha256)
        extract_kit(archive, work, commit)
        archive.unlink()
        kit = work / 'kit'
        if args.app == 'base_player':
            configure_kit(kit, prebaked_fonts=True)   # Base Player's own font atlas; other apps keep the kit's
        target = work / 'apps' / args.app
        target.mkdir(parents=True)
        for entry in sorted(source.iterdir()):
            if entry.is_symlink():
                raise RuntimeError('Symlinks are not supported in app source')
            if entry.is_file() and entry.suffix in ['.js', '.json', '.png']:
                shutil.copyfile(entry, target / entry.name)
        tool = kit / 'tools/build.py'
        sys.path.insert(0, str(tool.parent))
        module_spec = importlib.util.spec_from_file_location('airplay_store_kit_build', tool)
        build = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(build)
        build.KIT, build.SDK = str(kit), str(sdk)
        build.APPS, build.DIST = str(target.parent), str(work / 'dist')
        build.build(args.app)
        package = work / 'dist' / args.app / 'source'
        metadata_file = package / 'package.json'
        metadata = json.loads(metadata_file.read_text(encoding='utf8'))
        metadata['mguHmi'] = ['ID7']
        metadata['license'] = 'GPL-3.0-or-later'
        # The receiver (UxPlay) runs under the app's own UID and needs the
        # uplink for YouTube/HLS; mgu-deploy grants it through this flag.
        # xDrive Off talks only to the car's own diagnostic link: no internet.
        if args.app == 'base_player':
            metadata['mguInternet'] = True
        metadata_file.write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf8')
        if args.release_package:
            shutil.rmtree(package / 'node_modules' / 'oap-sdk', ignore_errors=True)
        shutil.copyfile(work / 'LICENSE', package / 'javascript/kit/LICENSE.idrive7-apps')
        for name in ['LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md']:
            shutil.copyfile(ROOT / name, package / name)
        if (source / 'NOTICE').is_file():
            shutil.copyfile(source / 'NOTICE', package / 'NOTICE.app')   # the app's own attribution
        artifact = output / (args.app + '@' + args.version + '.tgz')
        # Reproducible archive: sorted members, root-owned, fixed mtime.
        with artifact.open('wb') as raw, gzip.GzipFile(fileobj=raw, filename='', mode='wb', mtime=0) as zipped, \
                tarfile.open(fileobj=zipped, mode='w') as result:
            for entry in sorted(package.rglob('*')):
                if entry.is_symlink():
                    raise RuntimeError('Symlink in frontend package')
                if not entry.is_file():
                    continue
                item = tarfile.TarInfo(entry.relative_to(package).as_posix())
                item.size = entry.stat().st_size
                item.uid = item.gid = item.mtime = 0
                item.mode = 0o644
                with entry.open('rb') as data:
                    result.addfile(item, data)
        print('Store frontend package: ' + artifact.name)


if __name__ == '__main__':
    main()
