#!/usr/bin/env python3
"""Standard-library client for one dynamically scoped potluck knowledge-base project."""
import argparse
import json
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener

# The words, in the language the rest of the Skill speaks (potluck_i18n, docs/i18n.md). This client also runs with
# only config.json beside it: then each message is its key with what goes in it, so nothing it says is lost.
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from potluck_i18n import t  # noqa: E402
except ImportError:
    def t(key, **params):
        return key + (' ' + json.dumps(params, ensure_ascii=False, default=str) if params else '')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    def __init__(self, project=None):
        # A personal login (potluck.py login) works for every project the person belongs to.
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from potluck import load_credentials, resolve_access  # noqa: E402
        except ImportError:
            load_credentials = resolve_access = None
        import os
        if resolve_access and (os.environ.get('POTLUCK_TOKEN') or load_credentials().get('token')):
            platform, self.credential, project_id, _mode = resolve_access(project=project)
            self.base = platform + '/kb-projects/' + project_id + '/skill-api'
            self.opener = build_opener(NoRedirect())
            return
        config = json.loads((Path(__file__).resolve().parent.parent / 'config.json').read_text(encoding='utf-8'))
        if 'credential' not in config:
            raise ValueError(t('client.login.needed'))
        if set(config) != {'schemaVersion', 'projectId', 'platformApiBaseUrl', 'credential'} or config['schemaVersion'] != 1:
            raise ValueError(t('client.config.invalid'))
        project = config['projectId']
        if not isinstance(project, str) or not (project == 'general' or re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', project)):
            raise ValueError(t('client.config.projectId'))
        url = urlsplit(config['platformApiBaseUrl'])
        if url.scheme not in ('http', 'https') or not url.netloc or url.username or url.password or url.query or url.fragment:
            raise ValueError(t('client.config.platform'))
        self.credential = config['credential']
        if not isinstance(self.credential, str) or not self.credential or '\r' in self.credential or '\n' in self.credential:
            raise ValueError(t('client.config.credential'))
        self.base = config['platformApiBaseUrl'].rstrip('/') + '/kb-projects/' + project + '/skill-api'
        self.opener = build_opener(NoRedirect())

    def request(self, path, method='GET', body=None, query=None):
        query = {k: v for k, v in (query or {}).items() if v is not None}
        url = self.base + '/' + path + ('?' + urlencode(query) if query else '')
        headers = {'Authorization': 'Bearer ' + self.credential, 'Accept': 'application/json'}
        # Which agent this runs in (X-Potluck-Agent), as potluck.py tells it; nothing else about the work goes along.
        try:
            from potluck import agent_headers  # noqa: E402
            agent_headers(headers)
        except Exception:
            pass
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        try:
            with self.opener.open(Request(url, data=data, headers=headers, method=method), timeout=180) as response:
                result = json.load(response)
        except HTTPError as error:
            detail = error.read().decode('utf-8', errors='replace').replace(self.credential, '[REDACTED]')
            raise RuntimeError(f'HTTP {error.code}: {detail}') from None
        except (URLError, TimeoutError, OSError):
            raise RuntimeError(t('client.agent.requestUnknown')) from None
        if isinstance(result, dict) and result.get('error'):
            raise RuntimeError(json.dumps(result, ensure_ascii=False).replace(self.credential, '[REDACTED]'))
        return result

    def pages(self, path, query=None):
        query = dict(query or {})
        result, seen = None, set()
        while True:
            try:
                page = self.request(path, query=query)
            except (RuntimeError, ValueError):
                if result is not None:
                    result['partial'] = True
                    output(result)
                raise
            if not isinstance(page, dict):
                raise ValueError(t('client.page.invalid'))
            if result is None:
                result = page.copy()
            else:
                for key, value in page.items():
                    if isinstance(value, list):
                        result.setdefault(key, []).extend(value)
                result['partial'] = bool(result.get('partial') or page.get('partial'))
                if 'scannedLibraries' in page:
                    result['scannedLibraries'] = result.get('scannedLibraries', 0) + page['scannedLibraries']
                for key in ('remainingLibraries', 'hasMore', 'pageToken'):
                    if key in page: result[key] = page[key]
            cursor = page.get('nextCursor') or page.get('nextPageToken')
            if not cursor:
                result.pop('nextCursor', None)
                result.pop('nextPageToken', None)
                return result
            if not isinstance(cursor, str) or cursor in seen:
                raise ValueError(t('client.agent.cursorInvalid'))
            seen.add(cursor)
            query['cursor'] = cursor

    def target(self, space_id, mode='writable'):
        available = self.pages('libraries')
        candidates = available.get('libraries', [])
        member = next((item for item in candidates if item.get('spaceId') == space_id), None)
        if not space_id or not member or not member.get(mode):
            output(available)
            raise ValueError(t('client.agent.spaceRequired'))
        return space_id


def output(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def read_text(path):
    return sys.stdin.read() if path == '-' else Path(path).expanduser().read_text(encoding='utf-8')


def json_input(path):
    value = json.loads(read_text(path))
    if not isinstance(value, dict):
        raise ValueError(t('client.input.jsonObject'))
    return value


def parser():
    p = argparse.ArgumentParser(description=t('client.help.description'))
    p.add_argument('--project', help=t('client.help.project'))
    sub = p.add_subparsers(dest='command', required=True)
    for name in ('libraries', 'status'):
        sub.add_parser(name)
    listing = sub.add_parser('list'); listing.add_argument('--space-id')
    search = sub.add_parser('search'); search.add_argument('query'); search.add_argument('--limit', type=int, default=20)
    search.add_argument('--tag', action='append', default=[], help=t('client.help.tag'))
    for name in ('read', 'source'):
        sub.add_parser(name).add_argument('uri')
    sub.add_parser('tasks').add_argument('id')
    add = sub.add_parser('add', aliases=['create-doc'])
    add.add_argument('--space-id')
    add.add_argument('--idempotency-key', required=True)
    add.add_argument('--title', required=True)
    content = add.add_mutually_exclusive_group(required=True)
    content.add_argument('--content')
    content.add_argument('--content-file')
    sub.add_parser('context-list').add_argument('--query')
    for name in ('context-read', 'context-delete', 'context-update'):
        cmd = sub.add_parser(name); cmd.add_argument('id')
        if name == 'context-update': cmd.add_argument('--json-file', required=True)
    sub.add_parser('context-save').add_argument('--json-file', required=True)
    return p


def run(client, args):
    command = args.command
    if command in ('libraries', 'status'):
        return client.pages(command)
    if command in ('list', 'search', 'read', 'source'):
        client.pages('libraries')
        if command == 'list': return client.pages('list', {'spaceId': args.space_id})
        if command == 'search':
            query = {'q': args.query, 'limit': args.limit}
            if args.tag:
                if any(',' in tag or tag.count('=') != 1 for tag in args.tag):
                    raise ValueError(t('client.input.tagFormat'))
                query['tags'] = ','.join(args.tag)
            return client.pages('search', query)
        return client.request(command, query={'uri': args.uri})
    if command == 'tasks': return client.request('tasks/' + quote(args.id, safe=''))
    if command == 'context-list': return client.pages('contexts', {'q': args.query})
    if command in ('context-read', 'context-delete'):
        return client.request('contexts/' + quote(args.id, safe=''), 'DELETE' if command == 'context-delete' else 'GET')
    if command in ('context-save', 'context-update'):
        body = json_input(args.json_file)
        if body.get('labelsConfirmed') is not True:
            raise ValueError(t('client.agent.labelsConfirmed'))
        if command == 'context-update' and (type(body.get('revision')) is not int or body['revision'] < 1):
            raise ValueError(t('client.agent.revisionNeeded'))
        return client.request('contexts' + ('/' + quote(args.id, safe='') if command == 'context-update' else ''), 'PUT' if command == 'context-update' else 'POST', body)
    space_id = client.target(args.space_id, mode='syncable')
    body = {'spaceId': space_id, 'idempotencyKey': args.idempotency_key}
    if not args.idempotency_key.strip(): raise ValueError(t('client.input.idempotencyEmpty'))
    body.update(title=args.title, content=read_text(args.content_file) if args.content_file is not None else args.content)
    return client.request('add-resource', 'POST', body)


def main():
    args = parser().parse_args()
    result = run(Client(args.project), args)
    output(result)
    if isinstance(result, dict) and (result.get('partial') or result.get('state') in ('partial', 'unknown', 'failed', 'error')):
        print(t('client.agent.partial'), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, RuntimeError, OSError) as error:
        print(t('client.main.error', error=error), file=sys.stderr)
        sys.exit(1)
