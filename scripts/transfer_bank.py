"""Copy a private BAAC SQLite snapshot and its figures to a private Supabase project."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from app import InputError, attempt_topics, decode, has_unscored_source, question_references, validate_backup, validate_figures
from taxonomy import CURRICULUM, classify, path_for


MANIFEST = 'baac-private-export.json'
STORAGE_BUCKET = 'question-figures'
FIGURE_FIELDS = ('question_images', 'option_images', 'answer_images')
ASSET_NAME = re.compile(r'[a-f0-9]{64}\.png')
PROJECT_REF = re.compile(r'[a-z0-9]{20}')
PNG_HEADER = b'\x89PNG\r\n\x1a\n'
ALLOWED_TABLES = {'baac_curriculum', 'baac_question_contexts', 'baac_questions', 'baac_attempts'}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def private_directory(path):
    path = path.resolve()
    if ROOT in (path, *path.parents) or any((folder / '.git').exists() for folder in (path, *path.parents)):
        raise ValueError('Use a private transfer directory outside the app workspace and Git repositories.')
    return path


def list_unique(items, field):
    if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
        raise ValueError(f'Invalid {field} records.')
    identities = set()
    for row in items:
        identifier = row.get('id')
        if not isinstance(identifier, str) or not identifier or identifier in identities:
            raise ValueError(f'Missing or duplicate ID in {field} records.')
        identities.add(identifier)
    return identities


def figure_names(questions):
    names = set()
    for question in questions:
        for field in FIGURE_FIELDS:
            figures = question.get(field, [])
            if not isinstance(figures, list):
                raise ValueError('Invalid figure list in a question.')
            if field == 'option_images':
                if field in question and len(figures) != len(question['options']):
                    raise ValueError('Invalid option figure count in a question.')
                figures = [figure for figure in figures if figure is not None]
            validate_figures(figures)
            for figure in figures:
                names.add(figure['file'])
    return names


def verified_png(directory, filename):
    if not ASSET_NAME.fullmatch(filename):
        raise ValueError('Invalid figure filename in the transfer manifest.')
    path = directory / filename
    if path.is_symlink():
        raise ValueError('Transfer figure files must be regular files.')
    data = path.read_bytes()
    if not data.startswith(PNG_HEADER) or sha256(data).hexdigest() + '.png' != filename:
        raise ValueError(f'Figure {filename} failed its content hash check.')
    return data


def validate_attempt(attempt, now):
    # Finished backups use the app's normal validation. An active row is checked against
    # an acceptable finishing timestamp without changing the live deadline.
    check = attempt.copy()
    if check.get('finished') is None:
        check['finished'] = min(check['deadline'], now)
    questions = []
    for q in check['questions']:
        item = q.copy()
        if item.get('source_pdf') is None:
            item.pop('source_pdf', None)
        if (item.get('curriculum') and item['category'] in check['categories']
                and not set(item['curriculum']).intersection(check['categories'])):
            # Historic rounds saved Thai category display labels before curriculum IDs.
            item.pop('curriculum')
        questions.append(item)
    check['questions'] = questions
    try:
        validate_backup(check, now)
    except InputError as error:
        raise ValueError(f'Invalid saved attempt {attempt.get("id", "")}.') from error


def validate_snapshot(snapshot):
    if snapshot.get('format') != 1:
        raise ValueError('Unsupported BAAC transfer format.')
    curriculum = snapshot['curriculum']
    expected = [{'id': node['id'], 'sort_order': i, 'data': node} for i, node in enumerate(CURRICULUM)]
    if curriculum != expected:
        raise ValueError('The transfer contains a different BAAC syllabus version.')
    contexts = snapshot['contexts']
    context_ids = list_unique(contexts, 'context')
    for context in contexts:
        if not isinstance(context['text'], str) or sha256(context['text'].encode('utf-8')).hexdigest() != context['id']:
            raise ValueError('A shared passage failed its content hash check.')
    rows = snapshot['questions']
    list_unique(rows, 'question')
    if not rows:
        raise ValueError('The transfer contains no current bank questions.')
    for row in rows:
        question = row['data']
        options = question['options']
        correct = question.get('correct')
        path = question.get('curriculum')
        if (row['id'] != question['id'] or row['category'] != question['category']
                or not isinstance(row['enabled'], bool) or not path or path != path_for(path[-1])
                or not isinstance(options, list)
                or (row['enabled'] and not ((type(correct) is int and 0 <= correct < len(options))
                                            or has_unscored_source(question)))):
            raise ValueError(f'Invalid bank question {row["id"]}.')
        if question.get('context_id') and question['context_id'] not in context_ids:
            raise ValueError(f'Question {row["id"]} refers to a missing passage.')
    attempts = snapshot['attempts']
    list_unique(attempts, 'attempt')
    if sum(attempt.get('finished') is None for attempt in attempts) > 1:
        raise ValueError('Multiple active SQLite attempts require a consistent source backup.')
    now = int(time.time())
    for attempt in attempts:
        validate_attempt(attempt, now)
    bank_assets = figure_names(row['data'] for row in rows)
    attempt_assets = figure_names(question for attempt in attempts for question in attempt['questions'])
    declared = snapshot['figures']
    if declared != sorted(bank_assets | attempt_assets):
        raise ValueError('The transfer figure manifest differs from the figures referenced by the questions.')
    return bank_assets, attempt_assets


def export_snapshot(database_path, figures_path, output_path):
    output_path = private_directory(output_path)
    if output_path.exists():
        raise ValueError('The export destination already exists. Choose a new private directory.')
    uri = database_path.resolve().as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True, timeout=10)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute('BEGIN')
        contexts = [dict(row) for row in conn.execute('SELECT id, text FROM question_contexts ORDER BY id')]
        questions = []
        for row in conn.execute('SELECT id, category, data, enabled FROM questions WHERE enabled IN (0, 1) ORDER BY id'):
            question = question_references(json.loads(row['data']))
            question['curriculum'] = question.get('curriculum') or classify(question)
            questions.append(dict(id=row['id'], category=row['category'], data=question, enabled=bool(row['enabled'])))
        paths = {row['id']: row['data']['curriculum'] for row in questions}
        attempts = []
        for row in conn.execute('SELECT * FROM attempts ORDER BY started, id'):
            attempt = attempt_topics(decode(row), paths)
            attempt['questions'] = [question_references(question) for question in attempt['questions']]
            attempts.append(attempt)
    assets = figure_names(row['data'] for row in questions)
    assets |= figure_names(question for attempt in attempts for question in attempt['questions'])
    snapshot = {
        'format': 1,
        'created_at': int(time.time()),
        'curriculum': [{'id': node['id'], 'sort_order': i, 'data': node} for i, node in enumerate(CURRICULUM)],
        'questions': questions,
        'contexts': contexts,
        'attempts': attempts,
        'figures': sorted(assets),
    }
    validate_snapshot(snapshot)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='.baac-export-', dir=output_path.parent) as temporary:
        directory = Path(temporary) / 'snapshot'
        directory.mkdir(mode=0o700)
        (directory / 'figures').mkdir(mode=0o700)
        for name in snapshot['figures']:
            (directory / 'figures' / name).write_bytes(verified_png(figures_path, name))
        (directory / MANIFEST).write_bytes(encode(snapshot))
        directory.rename(output_path)
    print_summary(snapshot)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, newurl):
        return None


class RemoteError(ValueError):
    def __init__(self, operation, status):
        self.status = status
        super().__init__(f'{operation} failed with HTTP {status}.')


class Supabase:
    def __init__(self, project_ref, key):
        if not PROJECT_REF.fullmatch(project_ref):
            raise ValueError('Provide the exact 20-character Supabase project ref.')
        self.base = f'https://{project_ref}.supabase.co'
        self.headers = {'apikey': key, 'User-Agent': 'BAAC-private-migration/1'}
        if not key.startswith('sb_secret_'):
            try:
                body = key.split('.')[1]
                claims = json.loads(base64.urlsafe_b64decode(body + '=' * (-len(body) % 4)))
                if claims['role'] != 'service_role' or claims.get('ref', project_ref) != project_ref:
                    raise ValueError()
            except (ValueError, IndexError, KeyError, TypeError) as error:
                raise ValueError('Supply a Supabase secret key or the service-role JWT for this project.') from error
            self.headers['Authorization'] = f'Bearer {key}'
        self.opener = build_opener(NoRedirect)

    def request(self, method, endpoint, operation, *, body=None, headers=None):
        for attempt in range(3):
            request = Request(self.base + endpoint, method=method, data=body, headers=self.headers | (headers or {}))
            try:
                with self.opener.open(request, timeout=30) as response:
                    return response.read()
            except HTTPError as error:
                status = error.code
                error.close()
                if status not in (429, 502, 503, 504) or attempt == 2:
                    raise RemoteError(operation, status) from None
            except (URLError, TimeoutError):
                if attempt == 2:
                    raise ValueError(f'{operation} could not reach the selected Supabase project.') from None
            time.sleep(2 ** attempt)

    def preflight(self, owner):
        bucket = json.loads(self.request('GET', f'/storage/v1/bucket/{STORAGE_BUCKET}', 'Private bucket check'))
        if bucket.get('id') != STORAGE_BUCKET or bucket.get('public') is not False:
            raise ValueError('The destination question-figures bucket must be private.')
        if owner:
            data = json.loads(self.request('GET', f'/auth/v1/admin/users/{owner}', 'Destination owner check'))
            if data.get('id') != owner:
                raise ValueError('The destination owner UUID did not match the Supabase user.')

    def ensure_png(self, filename, data):
        endpoint = f'/storage/v1/object/{STORAGE_BUCKET}/{filename}'
        try:
            self.request('POST', endpoint, f'Upload {filename}', body=data, headers={'Content-Type': 'image/png'})
        except RemoteError as error:
            if error.status not in (400, 409):
                raise
            stored = self.request('GET', f'/storage/v1/object/authenticated/{STORAGE_BUCKET}/{filename}',
                                  f'Verify existing figure {filename}')
            if stored != data:
                raise ValueError(f'The existing destination figure does not match: {filename}')

    def write_rows(self, table, rows, *, conflict='id', keep_duplicates=False):
        if table not in ALLOWED_TABLES:
            raise ValueError('Unknown migration table.')
        endpoint = f'/rest/v1/{table}?' + urlencode({'on_conflict': conflict})
        action = 'ignore-duplicates' if keep_duplicates else 'merge-duplicates'
        headers = {'Content-Type': 'application/json', 'Prefer': f'resolution={action},return=minimal'}
        for start in range(0, len(rows), 50):
            self.request('POST', endpoint, f'Write {table}', body=encode(rows[start:start + 50]), headers=headers)

    def active_attempt(self, owner):
        query = urlencode({'owner_id': f'eq.{owner}', 'finished': 'is.null', 'select': 'id', 'limit': 1})
        rows = json.loads(self.request('GET', f'/rest/v1/baac_attempts?{query}', 'Check destination attempt'))
        return rows[0]['id'] if rows else None


def import_snapshot(directory, supabase, owner=None, *, bank_only=False):
    directory = private_directory(directory)
    manifest = directory / MANIFEST
    if manifest.is_symlink() or (directory / 'figures').is_symlink():
        raise ValueError('The transfer manifest and figures directory must be local files.')
    snapshot = json.loads(manifest.read_bytes())
    bank_assets, attempt_assets = validate_snapshot(snapshot)
    names = bank_assets if bank_only else bank_assets | attempt_assets
    figures = directory / 'figures'
    for filename in names:
        verified_png(figures, filename)

    attempts = []
    if not bank_only:
        now = int(time.time())
        for item in snapshot['attempts']:
            active = item['finished'] is None and item['deadline'] > now
            finished = None if active else item['finished'] if item['finished'] is not None else item['deadline']
            attempts.append(item | {'owner_id': owner, 'finished': finished})
    supabase.preflight(owner)
    local_active = next((item['id'] for item in attempts if item['finished'] is None), None)
    if local_active and supabase.active_attempt(owner) not in (None, local_active):
        raise ValueError('The destination owner has another active attempt. Complete it before importing.')

    total = len(names)
    with ThreadPoolExecutor(max_workers=4) as workers:
        def upload(filename):
            supabase.ensure_png(filename, verified_png(figures, filename))

        for count, _ in enumerate(workers.map(upload, sorted(names)), start=1):
            if count % 50 == 0 or count == total:
                print(f'Figures verified at destination: {count}/{total}', flush=True)
    supabase.write_rows('baac_curriculum', snapshot['curriculum'])
    supabase.write_rows('baac_question_contexts', snapshot['contexts'])
    supabase.write_rows('baac_questions', snapshot['questions'])
    supabase.write_rows('baac_attempts', attempts, conflict='owner_id,id', keep_duplicates=True)
    print_summary(snapshot | {'attempts': attempts, 'figures': names})


def print_summary(snapshot):
    rows = snapshot['questions']
    held = sum(not row['enabled'] for row in rows)
    unscored = sum(row['enabled'] and row['data']['correct'] is None for row in rows)
    print(f'{len(rows) - held - unscored} scored questions, {unscored} unscored questions, {held} held questions, '
          f'{len(snapshot["contexts"])} shared passages, {len(snapshot["figures"])} figures, '
          f'{len(snapshot["attempts"])} attempts')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export', help='read a consistent SQLite snapshot into a private directory')
    export.add_argument('--database', type=Path, default=ROOT / 'baac_exam.db')
    export.add_argument('--figures', type=Path, default=ROOT / 'static' / 'figures')
    export.add_argument('--output', type=Path, required=True)
    upload = commands.add_parser('import', help='write a verified snapshot into the selected private Supabase project')
    upload.add_argument('--input', type=Path, required=True)
    upload.add_argument('--project-ref', required=True)
    upload.add_argument('--owner', type=UUID, help='the Supabase Auth account receiving the attempts')
    upload.add_argument('--bank-only', action='store_true', help='import bank metadata and its figures only')
    args = parser.parse_args()

    try:
        if args.command == 'export':
            export_snapshot(args.database, args.figures, args.output)
        else:
            if args.bank_only and args.owner:
                raise ValueError('Choose either an owner for attempt migration or --bank-only.')
            if not args.bank_only and not args.owner:
                raise ValueError('Provide the Supabase Auth owner UUID or choose --bank-only.')
            key = os.environ.get('SUPABASE_SERVICE_ROLE_KEY')
            if not key:
                raise ValueError('Set SUPABASE_SERVICE_ROLE_KEY in the migration process environment.')
            client = Supabase(args.project_ref, key)
            import_snapshot(args.input, client, str(args.owner) if args.owner else None, bank_only=args.bank_only)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as error:
        print(f'Transfer stopped: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
