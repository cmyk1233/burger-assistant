"""Download and index published source dumps with resumable per-file checkpoints."""

import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass
from html.parser import HTMLParser
import itertools
import json
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
from threading import Event, Thread
import hashlib
import time
import unicodedata
from urllib.request import Request, urlopen
from xml.etree import ElementTree

import pyarrow.parquet as parquet


GIB = 1024**3
ROOT = Path(__file__).resolve().parents[2]
WIKI = 'https://huggingface.co'
WIKI_REPO = 'wikimedia/wikipedia'
WIKI_SNAPSHOT = '20231101.en'
STACK = 'https://archive.org'
STACK_SITES = (
    'astronomy.stackexchange.com', 'earthscience.stackexchange.com',
    'cooking.stackexchange.com', 'biology.stackexchange.com',
    'travel.stackexchange.com', 'bicycles.stackexchange.com',
    'physics.stackexchange.com', 'english.stackexchange.com',
    'gaming.stackexchange.com', 'diy.stackexchange.com', 'superuser.com',
    'askubuntu.com',
)
INSERT = '''
INSERT INTO documents(title, title_key, body, url, collection, kind, license, question_url)
VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(url) DO NOTHING
'''


@dataclass(frozen=True)
class Source:
    name: str
    collection: str
    url: str
    size: int
    kind: str
    digest: str = ''


def json_url(url):
    request = Request(url, headers={'User-Agent': 'BurgerLocalLibrary/0.2'})
    with urlopen(request, timeout=30) as response:
        return json.load(response)


def sources():
    wiki_files = json_url(f'{WIKI}/api/datasets/{WIKI_REPO}/tree/main/{WIKI_SNAPSHOT}?limit=100')
    wikipedia = [
        Source(Path(item['path']).name, 'English Wikipedia',
               f'{WIKI}/datasets/{WIKI_REPO}/resolve/main/{item["path"]}?download=true',
               item['size'], 'article', item.get('lfs', {}).get('oid', ''))
        for item in wiki_files if item['path'].endswith('.parquet')
    ]
    stack_files = {item['name']: item
                   for item in json_url(f'{STACK}/metadata/stackexchange')['files']}
    questions = [
        Source(f'{site}.7z', site, f'{STACK}/download/stackexchange/{site}.7z',
               int(stack_files[f'{site}.7z']['size']), 'qa', stack_files[f'{site}.7z'].get('sha1', ''))
        for site in STACK_SITES if f'{site}.7z' in stack_files
    ]
    return [source for pair in itertools.zip_longest(questions, wikipedia) for source in pair if source]


def verify(source, path, stop):
    if not source.digest:
        return
    digest = hashlib.sha256() if len(source.digest) == 64 else hashlib.sha1()
    with path.open('rb') as data:
        for block in iter(lambda: data.read(1024 * 1024), b''):
            if stop.is_set():
                raise RuntimeError(f'Paused verification of {source.name}')
            digest.update(block)
    if digest.hexdigest() != source.digest.lower():
        path.unlink()
        raise RuntimeError(f'Archive checksum failed for {source.name}')


def download(source, cache, stop, bandwidth):
    target = cache / source.name
    partial = cache / (source.name + '.part')
    if target.exists() and target.stat().st_size == source.size:
        verify(source, target, stop)
        return target
    if partial.exists() and partial.stat().st_size > source.size:
        partial.unlink()
    curl = 'curl.exe' if shutil.which('curl.exe') else 'curl'

    for attempt in range(3):
        if stop.is_set():
            raise RuntimeError(f'Paused download of {source.name}')
        if partial.exists() and partial.stat().st_size == source.size:
            verify(source, partial, stop)
            partial.replace(target)
            return target
        # A fresh URL avoids stale signed redirects for Hugging Face's bulk files.
        separator = '&' if '?' in source.url else '?'
        url = f'{source.url}{separator}download_at={time.time_ns()}'
        with subprocess.Popen([
            curl, '--location', '--fail', '--silent', '--show-error', '--connect-timeout', '20',
            '--max-time', '480', '--speed-limit', '65536', '--speed-time', '18',
            '--limit-rate', f'{bandwidth}k',
            '--continue-at', '-', '--output', str(partial), url,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as transfer:
            while transfer.poll() is None:
                if stop.wait(0.25):
                    transfer.terminate()
                    raise RuntimeError(f'Paused download of {source.name}')
            exit_code = transfer.returncode
        if partial.exists() and partial.stat().st_size == source.size:
            verify(source, partial, stop)
            partial.replace(target)
            return target
        if exit_code in (33, 36) and partial.exists():
            partial.unlink()
        stop.wait(2**attempt)

    raise RuntimeError(f'Download incomplete for {source.name}')


def title_key(title):
    return ' '.join(unicodedata.normalize('NFKC', title).lower().split())


def articles(source, path):
    file = parquet.ParquetFile(path)
    for batch in file.iter_batches(batch_size=1200, columns=['title', 'text', 'url']):
        titles, texts, urls = (batch.column(index).to_pylist() for index in range(3))
        for title, body, url in zip(titles, texts, urls):
            if title and body and url and url.startswith('https://en.wikipedia.org/'):
                yield (title, title_key(title), body, url, source.collection,
                       'article', 'CC BY-SA 3.0 / GFDL', None)
            else:
                yield None


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in {'p', 'li', 'br', 'div', 'pre', 'blockquote', 'h2', 'h3', 'tr'}:
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in {'p', 'li', 'div', 'pre', 'blockquote', 'h2', 'h3', 'tr'}:
            self.parts.append('\n')

    def handle_data(self, data):
        self.parts.append(data)


def html_text(value):
    parser = PlainText()
    parser.feed(value)
    parser.close()
    return re.sub(r'\n\s*\n\s*\n+', '\n\n', ''.join(parser.parts)).strip()


def stack_license(date):
    if date < '2011-04-08':
        return 'CC BY-SA 2.5'
    if date < '2018-05-02':
        return 'CC BY-SA 3.0'
    return 'CC BY-SA 4.0'


def accepted_answers(source, path):
    seven_zip = next((found for name in ('7zz', '7zr.exe', '7z') if (found := shutil.which(name))), None)
    if seven_zip is None:
        raise RuntimeError('Put 7-Zip’s 7z, 7zz, or 7zr executable on PATH to import Q&A archives.')
    with subprocess.Popen([seven_zip, 'x', '-so', str(path), 'Posts.xml'], stdout=subprocess.PIPE) as process:
        events = ElementTree.iterparse(process.stdout, events=('start', 'end'))
        _, root = next(events)
        accepted = {}
        for event, element in events:
            if event != 'end' or element.tag != 'row':
                continue
            post = element.attrib
            if post.get('PostTypeId') == '1' and post.get('AcceptedAnswerId') and post.get('Title'):
                accepted[post['AcceptedAnswerId']] = (
                    post['Id'], post['Title'], post.get('Body', ''), post.get('CreationDate', ''),
                )
            if post.get('PostTypeId') == '2' and post.get('Id') in accepted:
                answer_id = post['Id']
                question_id, title, question, question_date = accepted.pop(answer_id)
                answer = html_text(post.get('Body', ''))
                if answer:
                    question_license = stack_license(question_date)
                    answer_license = stack_license(post.get('CreationDate', ''))
                    license_name = answer_license if question_license == answer_license else f'{answer_license} (answer), {question_license} (question)'
                    yield (title, title_key(title), f'Question:\n{html_text(question)}\n\nAnswer:\n{answer}',
                           f'https://{source.collection}/a/{answer_id}', source.collection, 'qa',
                           license_name, f'https://{source.collection}/q/{question_id}')
            root.clear()

        if process.wait() != 0:
            raise RuntimeError(f'Could not read Posts.xml from {source.name}')


def progress(db, source, rows, added):
    db.execute('''UPDATE imports SET rows_read = ?, documents = documents + ? WHERE source = ?''',
               (rows, added, source.name))


def add_file(db, source, path, database, stop, maximum):
    db.execute('INSERT OR IGNORE INTO imports(source, collection) VALUES (?, ?)', (source.name, source.collection))
    db.commit()
    previous = db.execute('SELECT rows_read FROM imports WHERE source = ?', (source.name,)).fetchone()[0]
    records = articles(source, path) if source.kind == 'article' else accepted_answers(source, path)
    records = itertools.islice(records, previous, None)
    size = 6400 if source.kind == 'article' else 3200
    seen = previous

    while batch := list(itertools.islice(records, size)):
        if stop.is_set():
            return False
        if database.stat().st_size >= maximum:
            return False
        with db:
            result = db.executemany(INSERT, (record for record in batch if record is not None))
            seen += len(batch)
            progress(db, source, seen, result.rowcount)
        if seen // 25_000 != (seen - len(batch)) // 25_000:
            print(f'  {source.name}: {seen:,} rows processed', flush=True)
            if shutil.disk_usage(database.parent).free < 7 * GIB:
                raise RuntimeError('Paused with less than 7 GiB free. Completed batches are saved.')

    with db:
        db.execute('UPDATE imports SET complete = 1 WHERE source = ?', (source.name,))
    db.execute('PRAGMA wal_checkpoint(PASSIVE)')
    total = db.execute('SELECT sum(documents) FROM imports').fetchone()[0]
    bytes_used = database.stat().st_size
    print(f'Indexed {source.name}. Library: {total:,} documents, {bytes_used / GIB:.2f} GiB.', flush=True)
    path.unlink()
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=ROOT / 'data')
    parser.add_argument('--target-gib', type=float, default=25)
    parser.add_argument('--workers', type=int, default=4)
    parser.add_argument('--all', action='store_true', help='Import every source, even after the size target.')
    parser.add_argument('--bandwidth-kib', type=int, default=60_000)
    parser.add_argument('--pause-file', type=Path)
    parser.add_argument('--max-gib', type=float, default=100)
    args = parser.parse_args()
    args.directory.mkdir(parents=True, exist_ok=True)
    cache = args.directory / 'import'
    cache.mkdir(exist_ok=True)
    database = args.directory / 'knowledge.sqlite'
    with sqlite3.connect(database, timeout=30) as db:
        db.execute('PRAGMA journal_mode = WAL')
        db.execute('PRAGMA synchronous = NORMAL')
        db.execute('PRAGMA wal_autocheckpoint = 65536')
        db.execute('PRAGMA cache_size = -300000')
        db.executescript(Path(__file__).with_name('schema.sql').read_text(encoding='utf-8'))
        with db:
            db.execute("INSERT INTO documents_fts(documents_fts, rank) VALUES ('automerge', 8)")
            db.execute("INSERT INTO documents_fts(documents_fts, rank) VALUES ('crisismerge', 32)")
        done = {row[0] for row in db.execute('SELECT source FROM imports WHERE complete = 1')}
        failures = []
        maximum = args.max_gib * GIB

        def reached_target():
            return database.stat().st_size >= (maximum if args.all else min(maximum, args.target_gib * GIB))

        if not reached_target():
            stop = Event()
            pending = iter(source for source in sources() if source.name not in done)
            rate = max(64, args.bandwidth_kib // max(1, args.workers))

            def monitor():
                while not stop.wait(0.5):
                    if args.pause_file.exists():
                        stop.set()

            if args.pause_file:
                Thread(target=monitor, daemon=True).start()
            with ThreadPoolExecutor(max_workers=args.workers) as pool:
                def submit(source):
                    if shutil.disk_usage(cache).free < 7 * GIB + source.size * 3:
                        raise RuntimeError(f'Insufficient disk space to stage {source.name}')
                    return pool.submit(download, source, cache, stop, rate)

                queue = {submit(source): source for source in itertools.islice(pending, args.workers)}
                try:
                    while queue and not reached_target() and not stop.is_set():
                        completed, _ = wait(queue, return_when=FIRST_COMPLETED)
                        future = next(candidate for candidate in queue if candidate in completed)
                        source = queue.pop(future)
                        upcoming = next(pending, None)
                        if upcoming is not None:
                            queue[submit(upcoming)] = upcoming
                        print(f'Importing {source.name} ({source.size / 1_000_000:.0f} MB archive)', flush=True)
                        try:
                            path = future.result()
                        except RuntimeError as error:
                            print(error, flush=True)
                            failures.append(source.name)
                        else:
                            if not add_file(db, source, path, database, stop, maximum):
                                break
                finally:
                    stop.set()
                    for download_job in queue:
                        download_job.cancel()

        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        print(f'Library at {database}: {database.stat().st_size / GIB:.2f} GiB.', flush=True)
        if failures:
            print(f'Files queued for retry on next import: {", ".join(failures)}', flush=True)
        if args.pause_file and args.pause_file.exists():
            print('Paused. Completed batches are saved.', flush=True)
        elif not args.all and not reached_target():
            raise SystemExit('The available imports did not reach the size target.')


if __name__ == '__main__':
    main()
