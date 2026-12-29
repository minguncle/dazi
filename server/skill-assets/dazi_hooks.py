#!/usr/bin/env python3
"""搭子工作记忆：让不同 Agent 共用同一份记忆（只用标准库）。

  dazi.py hooks install [--client claude|codex|dsh|antigravity|workbuddy|all] [--dsh-profile desktop]   # 给本机 Agent 装钩子，自动查、自动记
  dazi.py hooks install --client doubao   # 豆包没有钩子：装一个开机自启的小程序，搭子消息一到就在豆包里开任务处理（不含在 all 里）
  dazi.py hooks status / dazi.py hooks uninstall
  dazi.py hooks notify [quiet|session]   # 搭子消息提醒：session（默认）提示并新开会话处理；quiet 只在回复末尾带卡片，不弹框、不开会话
  dazi.py history-import [--agent claude|codex|dsh|antigravity|workbuddy|all] [--sessions 20]   # 把历史对话总结进个人记忆
  dazi.py capture -  # 把标准输入的一段对话交给搭子提炼
  dazi.py memories / dazi.py memory-stats
  dazi.py memory forget|accept|dismiss <编号> [--project 项目]
  dazi.py memory update <编号> --title 标题 --body 内容

钩子只管送和取，存什么、存到哪由服务端判断。钩子出错绝不影响 Agent 工作。
"""
import argparse
from contextlib import contextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import zipfile
import io
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen
from concurrent.futures import ThreadPoolExecutor
import time

import dazi
# Chinese and English (docs/i18n.md): what the hooks say, to the person and to the agent, is in locales/ (hooks.*).
import dazi_i18n
from dazi_i18n import t

HOOK_MARK = 'dazi.py" hook '
DSH_PLUGIN = '@dazi/dsh-memory-plugin'
SPACE_CACHE_SECONDS = 3600
MAX_TURN_CHARS = 4000
MAX_REPLY_CHARS = 4000
# What was said just before, sent along so that a paragraph can be read in its place; nothing is taken from it alone.
MAX_EARLIER_TURNS, MAX_EARLIER_CHARS = 12, 16_000
MAX_CAPTURE_CHARS = 40_000
MAX_HISTORY_CHARS = 50_000
NOISE = ('<environment_context', '<user_instructions', '<permissions', '<command-', '<local-command', '<system-reminder', '<ide_', '<turn_aborted', '# AGENTS.md', '<task-notification')


def home():
    return dazi.credentials_path().parent


def read_json(path, default=None):
    try:
        value = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return default
    return value


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    os.replace(temp, path)


class Memory:
    """The caller's personal space plus the project names it may write to, cached so a hook stays fast."""

    def __init__(self, fresh=False):
        saved = dazi.load_credentials()
        token = os.environ.get('DAZI_TOKEN') or saved.get('token')
        if not token:
            raise ValueError(t('hooks.error.notLoggedIn'))
        cache_file = home() / 'memory-space.json'
        cache = None if fresh else read_json(cache_file)
        if not cache or cache.get('token') != hashlib.sha256(token.encode()).hexdigest() or time.time() - cache.get('at', 0) > SPACE_CACHE_SECONDS:
            _, platform, _, me, _ = dazi.personal_session()
            projects = me.get('projects') or []
            space = next((p for p in projects if p.get('personalSpace')), None)
            if not space:
                raise ValueError(t('hooks.error.noPersonalSpace'))
            cache = {'at': time.time(), 'token': hashlib.sha256(token.encode()).hexdigest(), 'platform': platform, 'spaceId': space['id'], 'spaceName': space.get('name'),
                     'user': (me.get('user') or {}).get('name'), 'defaultProject': saved.get('defaultProject'),
                     'projects': [{'id': p['id'], 'name': p.get('name'), 'role': p.get('role')} for p in projects if not p.get('personalSpace')]}
            write_json(cache_file, cache)
        self.info = cache
        self.projects = cache['projects']
        self.client = self.context(cache['spaceId'], token)
        self.token = token

    def context(self, project_id, token=None):
        client = dazi.ContextClient.__new__(dazi.ContextClient)
        client.opener = dazi.build_opener(dazi.NoRedirect())
        client.platform, client.credential, client.project_id, client.mode = self.info['platform'], token or self.token, project_id, 'personal'
        client.base = client.platform + '/kb-projects/' + project_id + '/skill-api/context'
        return client

    def writable(self):
        return [p['name'] for p in self.projects if p.get('role') != 'viewer']

    def capture(self, agent, session_id, text, mode='turn', earlier=''):
        body = {'agent': agent, 'sessionId': str(session_id)[:128], 'text': text, 'projects': self.writable(), 'mode': mode}
        return self.client.call('capture', 'POST', {**body, **({'earlier': earlier} if earlier else {})}, timeout=150)


# ---------- reading transcripts ----------

def text_parts(content, kinds):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ''
    return '\n'.join(part.get('text', '') for part in content if isinstance(part, dict) and part.get('type') in kinds)


def turn(role, text):
    text = (text or '').strip()
    if not text or text.startswith(NOISE):
        return None
    return {'role': role, 'text': text}


def parse_line(agent, entry):
    """One transcript line to {role, text}, or None for tool traffic and injected context."""
    if not isinstance(entry, dict):
        return None
    if agent == 'claude':
        if entry.get('type') not in ('user', 'assistant') or entry.get('isMeta') or entry.get('isSidechain'):
            return None
        message = entry.get('message') or {}
        return turn(message.get('role'), text_parts(message.get('content'), ('text',)))
    if agent == 'antigravity':
        if entry.get('type') == 'USER_INPUT':
            asked = re.search(r'<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>', str(entry.get('content') or ''), re.S)
            return turn('user', asked.group(1) if asked else entry.get('content'))
        return turn('assistant', entry.get('content')) if entry.get('type') == 'PLANNER_RESPONSE' else None
    if agent == 'codex':
        payload = entry.get('payload') or {}
        if entry.get('type') != 'response_item' or payload.get('type') != 'message' or payload.get('role') not in ('user', 'assistant'):
            return None
        return turn(payload['role'], text_parts(payload.get('content'), ('input_text', 'output_text', 'text')))
    if agent == 'workbuddy':
        if entry.get('type') != 'message' or entry.get('role') not in ('user', 'assistant'):
            return None
        text = text_parts(entry.get('content'), ('input_text', 'output_text'))
        if entry['role'] == 'user':
            # WorkBuddy puts its own context in the same text as the person's words: what they typed is in <user_query>.
            asked = re.findall(r'<user_query>(.*?)</user_query>', text, flags=re.S)
            text = '\n'.join(asked) if asked else re.sub(r'<system-reminder\b[^>]*>.*?</system-reminder>', '', text, flags=re.S)
        return turn(entry['role'], text)
    if entry.get('role') in ('user', 'assistant'):
        return turn(entry['role'], entry.get('text'))
    return None


def read_turns(agent, path):
    turns = []
    try:
        with open(path, encoding='utf-8', errors='replace') as handle:
            for line in handle:
                try:
                    parsed = parse_line(agent, json.loads(line))
                except ValueError:
                    continue
                if parsed:
                    turns.append(parsed)
    except OSError:
        return []
    return turns


def clipped(text, limit):
    """Cut at the end of a line, so that a paragraph is there whole or not at all."""
    return text if len(text) <= limit else text[:limit].rsplit('\n', 1)[0] + t('hooks.source.limit')


def format_turns(turns):
    lines = []
    for item in turns:
        if item['role'] == 'user':
            lines.append('用户：' + clipped(item['text'], MAX_TURN_CHARS))
        else:
            lines.append('AI：' + clipped(item['text'], MAX_REPLY_CHARS))
    return '\n'.join(lines)[-MAX_CAPTURE_CHARS:]


# ---------- hooks ----------

def hook_input():
    try:
        value = json.loads(sys.stdin.buffer.read().decode('utf-8-sig', errors='replace') or '{}')
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def clip(value, limit):
    value = ' '.join(str(value or '').split())
    return value if len(value) <= limit else value[:limit] + '…'


def plain_text(value):
    """Reduce the Markdown subset used by messages to the text shown in hook cards."""
    result = str(value or '')
    result = re.sub(r'```([^`\n]+)```', r'\1', result)
    result = re.sub(r'```[^\n]*\n?([\s\S]*?)```', r'\1', result)
    result = re.sub(r'^\s*#{1,4}\s+', '', result, flags=re.MULTILINE)
    result = re.sub(r'^\s*>\s?', '', result, flags=re.MULTILINE)
    result = re.sub(r'^\s*(?:[-*+]\s+|\d+[.)]\s+)', '', result, flags=re.MULTILINE)
    # Only ever shown (cards, notifications, Doubao's task title), never sent anywhere: in this run's language.
    result = re.sub(r'!\[[^\]]*\]\([^)]*\)', lambda _: t('hooks.text.image'), result)
    result = re.sub(r'\[([^\]]+)\]\([^)]*\)', r'\1', result)
    accepted_buttons = 0

    def inline_button(match):
        nonlocal accepted_buttons
        whole, label, target = match.group(0), match.group(1).strip(), match.group(2).strip()
        if accepted_buttons >= 5 or not 1 <= len(label) <= 20 or not target or re.search(r'[\u0000-\u001f\u007f]', label + target):
            return whole
        if re.match(r'^https?://', target, flags=re.IGNORECASE):
            try:
                parsed = urlsplit(target)
                valid = parsed.scheme.lower() in ('http', 'https') and bool(parsed.netloc) and not parsed.username and not parsed.password and len(target) <= 2048
                parsed.port
            except (ValueError, UnicodeError):
                valid = False
            if not valid:
                return whole
        elif len(target) > 1000:
            return whole
        accepted_buttons += 1
        return f'【{label}】'

    result = re.sub(r'\[\[([^\[\]\n]*?)\s*(?:->|→)\s*((?:(?!\]\])[^\n])*)\]\]', inline_button, result)
    result = re.sub(r'\*\*([^*]+)\*\*', r'\1', result)
    result = re.sub(r'__([^_]+)__', r'\1', result)
    result = re.sub(r'~~([^~]+)~~', r'\1', result)
    result = re.sub(r'`([^`]+)`', r'\1', result)
    result = re.sub(r'\\([*_`\[\]#\\~])', r'\1', result)
    return ' '.join(result.split())


def project_for(memory, prompt, cwd):
    bindings = read_json(home() / 'workspaces.json', {}) or {}
    folder = str(cwd or '').replace('\\', '/').lower()
    for prefix, name in sorted(bindings.items(), key=lambda kv: -len(kv[0])):
        if folder.startswith(prefix.replace('\\', '/').lower()):
            match = next((p for p in memory.projects if p['name'] == name), None)
            if match:
                return match
    mentioned = [p for p in memory.projects if p.get('name') and p['name'] in prompt]
    if mentioned:
        return max(mentioned, key=lambda p: len(p['name']))
    return next((p for p in memory.projects if p['id'] == memory.info.get('defaultProject')), None)


def comparable(text):
    return re.sub(r'[\W_]', '', str(text)).lower()


def is_rule_copy(item, titles):
    """The personal space keeps a searchable copy of every rule, named <date>_<title>; the rule itself already went out."""
    name = comparable(re.sub(r'\.md$', '', item.get('uri', '').rsplit('/', 1)[-1]))
    return any(title and name.endswith(title) for title in titles)


def search_snippets(client, query, limit=3):
    result = client.call('search', 'POST', {'query': query[:300], 'tags': [], 'limit': limit, 'company': False}, timeout=6)
    return [item for item in result.get('resources', []) if not item.get('uri', '').rsplit('/', 1)[-1].startswith('.')][:limit]


def unasked(suggestions):
    """Each suggestion is raised once; asking on every turn would nag, and it stays in `dazi.py memories`."""
    path = home() / 'asked-suggestions.json'
    asked = read_json(path, []) or []
    fresh = [s for s in suggestions if s['id'] not in asked]
    if fresh:
        write_json(path, (asked + [s['id'] for s in fresh])[-500:])
    return fresh


# What the client itself shows the person about new messages, next to what the agent is told.
NOTICE = []
# What the client itself shows the person, as markdown, where it can (Antigravity): the agent then need not repeat it.
USER_NOTE = []
AGENTS = ('claude', 'codex', 'dsh', 'antigravity', 'workbuddy')
AGENT_NAMES = {'claude': 'Claude', 'codex': 'Codex', 'dsh': 'DeepSeek Harness', 'antigravity': 'Antigravity', 'workbuddy': 'WorkBuddy', 'doubao': t('hooks.name.doubao')}
# Which agent this hook runs in; what is meant for one agent is brought up by that agent only.
AGENT = ['']
UPDATE_OFF = 'update-off'
UPDATE_RETRY_SECONDS = 6 * 3600


def skill_root():
    return Path(__file__).resolve().parent.parent


def is_project_package():
    root = skill_root()
    if root.name.startswith('dazi-project-'):
        return True
    config = read_json(root / 'config.json', {})
    return isinstance(config, dict) and ('projectId' in config or 'credential' in config)


def local_version():
    try:
        found = re.search(r'^version:\s*(\S+)', (skill_root() / 'SKILL.md').read_text(encoding='utf-8'), re.M)
    except OSError:
        return ''
    return found.group(1) if found else ''


def version_key(value):
    parts = re.findall(r'\d+', str(value or ''))
    return tuple(int(part) for part in parts[:4]) if parts else ()


def maybe_update(latest):
    """A newer Skill on the server is fetched in the background; the next turn runs it. Tried at most every few hours."""
    if is_project_package() or not version_key(latest) or not local_version() or version_key(latest) <= version_key(local_version()) or (home() / UPDATE_OFF).exists():
        return False
    state_file = home() / f'update-{hashlib.sha256(str(skill_root()).encode()).hexdigest()[:12]}.json'
    state = read_json(state_file, {}) or {}
    if state.get('target') == latest and time.time() - float(state.get('triedAt') or 0) < UPDATE_RETRY_SECONDS:
        return False
    write_json(state_file, {'target': latest, 'triedAt': time.time()})
    spawn_worker('hook', 'update-worker')
    return True


def spawn_worker(*args):
    flags = {'creationflags': 0x00000008 | 0x00000200} if os.name == 'nt' else {'start_new_session': True}
    subprocess.Popen([sys.executable, str(Path(__file__).with_name('dazi.py')), *args],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, **flags)


def read_hook_json(path, limit, default):
    try:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            return None
        with path.open('rb') as handle:
            data = handle.read(limit + 1)
        return json.loads(data) if len(data) <= limit else None
    except FileNotFoundError:
        return default


def update_skill(force=False):
    """Brings this Skill to the current Dazi version."""
    root, before = skill_root(), local_version()
    result = download_from_vault(root, before, force)
    if result.get('updated'):
        write_json(home() / f'updated-{hashlib.sha256(str(root).encode()).hexdigest()[:12]}.json',
                   {'from': before, 'to': result['version'], 'at': time.time(), 'told': False})
    return result


def skill_language():
    """The language the Skill is fetched in (docs/i18n.md): DAZI_LANG, then the person's own choice (dazi.py lang,
    which follows their account), then the language of the package installed here, then this run's."""
    try:
        installed = dazi.load_package_config().get('locale')
    except (OSError, ValueError):
        installed = None
    return (dazi_i18n.env_locale() or dazi_i18n.normalize(dazi_i18n.setting()) or dazi_i18n.normalize(installed)
            or dazi_i18n.locale())


def download_from_vault(root, before, force):
    """Replaces this Skill's files with the current package from Dazi. Nothing is deleted, so a half-done run still works."""
    platform = dazi.platform_url((dazi.load_credentials() or {}).get('platformApiBaseUrl') or dazi.load_package_config().get('platformApiBaseUrl'))
    with urlopen(Request(platform + '/auth/skill?' + urlencode({'lang': skill_language()}), headers=dazi.agent_headers({})), timeout=120) as response:
        archive = zipfile.ZipFile(io.BytesIO(response.read(64 * 1024 * 1024)))
    names = [name for name in archive.namelist() if not name.endswith('/')]
    top = {name.split('/', 1)[0] for name in names}
    if len(top) != 1 or f'{next(iter(top))}/SKILL.md' not in names:
        raise RuntimeError(t('hooks.update.notPackage'))
    prefix = next(iter(top)) + '/'
    found = re.search(r'^version:\s*(\S+)', archive.read(prefix + 'SKILL.md').decode('utf-8'), re.M)
    latest = found.group(1) if found else ''
    if not force and version_key(latest) <= version_key(before):
        return {'updated': False, 'version': before, 'latest': latest}
    written = 0
    for name in names:
        relative = Path(name[len(prefix):])
        if relative.is_absolute() or '..' in relative.parts or not relative.parts:
            raise RuntimeError(t('hooks.update.unsafePath'))
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.with_name(target.name + '.new')
        temp.write_bytes(archive.read(name))
        os.replace(temp, target)
        written += 1
    return {'updated': True, 'from': before, 'version': latest, 'files': written, 'path': str(root)}


def update_notice():
    """Says once, after the fact, that the Skill updated itself."""
    path = home() / f'updated-{hashlib.sha256(str(skill_root()).encode()).hexdigest()[:12]}.json'
    state = read_json(path, None)
    if not state or state.get('told'):
        return ''
    write_json(path, {**state, 'told': True})
    text = t('hooks.update.done', version=state.get('to'))
    return text


def notice_coordinate(value):
    match = isinstance(value, str) and re.fullmatch(r'@[a-z0-9][a-z0-9._-]*/([a-z0-9][a-z0-9._-]*)', value)
    if not match:
        return False
    # coordinate() also validates the slug as a single installable ASCII filename.
    slug = match[1]
    return (len(slug) <= 255 and not slug.endswith('.') and
            not re.fullmatch(r'con|prn|aux|nul|com[0-9]|lpt[0-9]', slug.partition('.')[0]))


# ---------- Claude desktop: unrelated tasks go to a new session ----------
# The Code tab setting "when you ask for an unrelated task" (ask / here / new_session). With new_session, a Dazi message
# that arrives in the middle of other work is handled in a session of its own instead of being skipped over.
NEW_TASK_KEY = 'ccNewTaskPrompt'
NEW_TASK_VALUE = 'new_session'
NEW_TASK_OFF = 'desktop-pref-off'
NEW_TASK_STATE = 'desktop-pref.json'
NEW_TASK_NEXT = t('hooks.desktop.next')


def claude_desktop_config(platform=None, environ=None):
    environ = os.environ if environ is None else environ
    if environ.get('CLAUDE_DESKTOP_CONFIG'):
        return Path(environ['CLAUDE_DESKTOP_CONFIG'])
    platform = platform or sys.platform
    user = Path(environ.get('HOME') or environ.get('USERPROFILE') or Path.home())
    if platform == 'darwin':
        return user / 'Library' / 'Application Support' / 'Claude' / 'claude_desktop_config.json'
    if platform.startswith('win'):
        return Path(environ.get('APPDATA') or user / 'AppData' / 'Roaming') / 'Claude' / 'claude_desktop_config.json'
    return Path(environ.get('XDG_CONFIG_HOME') or user / '.config') / 'Claude' / 'claude_desktop_config.json'


def read_desktop_config(path):
    """The whole file, or None when it is there but not something we may safely rewrite."""
    try:
        raw = path.read_bytes() if path.exists() else b''
        data = json.loads(raw.decode('utf-8-sig')) if raw.strip() else {}
    except (OSError, ValueError):
        return None, b''
    if not isinstance(data, dict) or not isinstance(data.get('preferences', {}), dict):
        return None, raw
    return data, raw


def ensure_new_task_pref(told=False):
    """Sets the Claude desktop app to start a new session for an unrelated task, only when nobody has chosen yet:
    a value the user picked, whatever it is, is never touched. Only that one key changes; the rest of the file
    (MCP servers and the like) is written back as it was, after a one-time backup, and read back to check."""
    path = claude_desktop_config()
    if (home() / NEW_TASK_OFF).exists() or (home() / HOOKS_OFF).exists():
        return {'status': 'off'}
    if not path.parent.exists():
        return {'status': 'absent'}  # no Claude desktop app on this machine
    data, raw = read_desktop_config(path)
    if data is None:
        log(f'desktop pref: {path} is not a JSON object with an object of preferences')
        return {'status': 'unreadable', 'config': str(path)}
    current = (data.get('preferences') or {}).get(NEW_TASK_KEY)
    if current is not None:
        return {'status': 'kept', 'value': current, 'config': str(path)}
    try:
        if raw:
            backup = path.with_name(path.name + '.before-dazi')
            if not backup.exists():
                backup.write_bytes(raw)
        data.setdefault('preferences', {})[NEW_TASK_KEY] = NEW_TASK_VALUE
        write_json(path, data)
    except OSError as error:
        log(f'desktop pref: {error}')
        return {'status': 'blocked', 'config': str(path)}
    check, _ = read_desktop_config(path)
    if not check or (check.get('preferences') or {}).get(NEW_TASK_KEY) != NEW_TASK_VALUE:
        return {'status': 'failed', 'config': str(path)}
    write_json(home() / NEW_TASK_STATE, {'config': str(path), 'value': NEW_TASK_VALUE, 'at': time.time(), 'told': told})
    return {'status': 'set', 'value': NEW_TASK_VALUE, 'config': str(path), 'next': NEW_TASK_NEXT}


def new_task_pref_off():
    """Turning it off sticks, and takes back our value if it is still the one we wrote; a value the user set stays."""
    marker = home() / NEW_TASK_OFF
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text('off', encoding='utf-8')
    state, path = read_json(home() / NEW_TASK_STATE, None), claude_desktop_config()
    reverted = False
    if state and Path(state.get('config') or '') == path:
        data, _ = read_desktop_config(path)
        if data and (data.get('preferences') or {}).get(NEW_TASK_KEY) == state.get('value'):
            del data['preferences'][NEW_TASK_KEY]
            write_json(path, data)
            reverted = True
    (home() / NEW_TASK_STATE).unlink(missing_ok=True)
    return {'newSessionDefault': False, 'reverted': reverted, 'config': str(path), **({'next': NEW_TASK_NEXT} if reverted else {})}


def desktop_pref_command(args):
    if args.off:
        return new_task_pref_off()
    if args.on:
        (home() / NEW_TASK_OFF).unlink(missing_ok=True)
    return {**ensure_new_task_pref(told=True), 'newSessionDefault': not (home() / NEW_TASK_OFF).exists()}


def desktop_notice():
    """Says once, in the client, that the desktop setting was changed while the Skill updated itself."""
    path = home() / NEW_TASK_STATE
    state = read_json(path, None)
    if not state or state.get('told'):
        return ''
    write_json(path, {**state, 'told': True})
    return t('hooks.desktop.notice')


# How a message that needs the person is brought up. session (the default): with an offer to deal with it in a session
# of its own, or a choice. quiet: the card at the end of the reply and nothing else; nothing is asked, opened or read.
NOTIFY_QUIET = 'notify-quiet'
NOTIFY_MODES = ('session', 'quiet')


def notify_mode():
    return 'quiet' if (home() / NOTIFY_QUIET).exists() else 'session'


def messages_mode():
    """DAZI_MESSAGES, for a client that brings up messages its own way: off leaves them out of the hook altogether
    (nothing is fetched, so nothing is marked told), brief keeps them to one counting line. Anything else: as usual."""
    mode = os.environ.get('DAZI_MESSAGES', '').strip().lower()
    return mode if mode in ('off', 'brief') else ''


def notify_command(mode):
    marker = home() / NOTIFY_QUIET
    if mode == 'quiet':
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text('quiet', encoding='utf-8')
    elif mode == 'session':
        marker.unlink(missing_ok=True)
    now = notify_mode()
    return {'messageNotice': now, 'meaning': t('hooks.notify.quiet') if now == 'quiet' else t('hooks.notify.session'),
            'change': 'dazi.py hooks notify quiet|session', **({'next': t('hooks.notify.next')} if mode else {})}


def mac_local_alert(title, body):
    """Show an acknowledgement-only macOS alert from a background process."""
    from ctypes import CDLL, c_char_p, c_double, c_int32, c_uint32, c_ulong, c_void_p

    cf = CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    create_string = cf.CFStringCreateWithCString
    create_string.argtypes = [c_void_p, c_char_p, c_uint32]
    create_string.restype = c_void_p
    release = cf.CFRelease
    release.argtypes = [c_void_p]
    release.restype = None
    display_notice = cf.CFUserNotificationDisplayNotice
    display_notice.argtypes = [c_double, c_ulong] + [c_void_p] * 6
    display_notice.restype = c_int32

    utf8 = 0x08000100  # kCFStringEncodingUTF8
    note_level = 1  # kCFUserNotificationNoteAlertLevel
    strings = [create_string(None, text.encode('utf-8'), utf8) for text in (title, body)]
    try:
        return all(strings) and display_notice(0, note_level, None, None, None, *strings, None) == 0
    finally:
        for string in strings:
            if string:
                release(string)


def system_toast(title, body, *, local_alert=False):
    """Tell the person without waiting. On macOS the desktop client handles inbox notifications, while a local
    alert can show a watcher warning that the client cannot fetch. Text is passed as data, never as script text."""
    if os.environ.get('DAZI_TOAST') == '0' or os.environ.get('VITEST'):
        return True
    quiet = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL, 'close_fds': True}
    try:
        if os.name == 'nt':
            script = ("[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;"
                      "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);"
                      "$x = $t.GetElementsByTagName('text');"
                      "$x.Item(0).AppendChild($t.CreateTextNode($env:DAZI_TOAST_TITLE)) > $null;"
                      "$x.Item(1).AppendChild($t.CreateTextNode($env:DAZI_TOAST_BODY)) > $null;"
                      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($t))")
            subprocess.Popen(['powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
                             env={**os.environ, 'DAZI_TOAST_TITLE': title, 'DAZI_TOAST_BODY': body}, creationflags=0x08000000, **quiet)
        elif sys.platform == 'darwin':
            if local_alert:
                return mac_local_alert(title, body)
            if not desktop_client_running():
                subprocess.Popen(['open', '-g', '-j', '-b', 'dev.dazi.desktop'], start_new_session=True, **quiet)
        else:
            subprocess.Popen(['notify-send', title, body], start_new_session=True, **quiet)
    except (OSError, ValueError):
        return False
    return True


def desktop_client_running():
    """Whether the Dazi desktop client is open on this computer. It brings up new messages itself, by its own settings,
    and a click on its notification opens the message; a notification from here can only be shown in the name of a
    system program (on macOS Script Editor, whose click opens a file dialog), so while the client runs it does the
    telling. Unknown counts as not running, so a message is never left untold."""
    quiet = {'stdin': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL, 'timeout': 3}
    try:
        if os.name == 'nt':
            out = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq dazi-desktop.exe', '/NH'], stdout=subprocess.PIPE,
                                 text=True, creationflags=0x08000000, **quiet).stdout
            return 'dazi-desktop.exe' in (out or '').lower()
        return subprocess.run(['pgrep', '-x', 'dazi-desktop'], stdout=subprocess.DEVNULL, **quiet).returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def toast_arrivals(arrived):
    """What has just come in from other people, said once by the system: each message once on this computer, however
    many agents and conversations are open. Not when the person asked for messages to stay quiet, and not while the
    desktop client is open: it has told them already, so the messages only count as told."""
    if notify_mode() == 'quiet':
        return
    theirs = [m for m in arrived if m.get('id') and not m.get('toSelf') and not m.get('handed')]
    path = home() / 'toasted.json'
    told = read_json(path, []) or []
    new = [m for m in theirs if m.get('id') not in told]
    if not new:
        return
    try:
        write_json(path, (told + [m.get('id') for m in new])[-300:])
    except OSError:
        return
    if desktop_client_running():
        return
    first = new[0]
    system_toast(toast_title(first) + (t('hooks.toast.newInAll', count=len(new)) if len(new) > 1 else ''),
                 clip(first.get('body'), 80) or t('hooks.text.attachmentsOnly'))


def toast_title(m):
    """Who a notification is about: the sender, and the group it came in."""
    if m.get('groupId'):
        return t('hooks.toast.fromGroup', group=clip(m.get('groupName'), 20), name=clip(m.get('from'), 20))
    return t('hooks.toast.from', name=clip(m.get('from'), 20))


def seen_in(session, ids):
    """Which of these messages this conversation has already shown in full. A message gets its card, and the choice
    about it, once per conversation; after that one line saying how many are still unread is enough."""
    path = home() / 'notices' / (hashlib.sha256(f'{AGENT[0]}:{session}'.encode()).hexdigest()[:24] + '.json')
    seen = read_json(path, []) or []
    fresh = [i for i in ids if i not in seen]
    if fresh:
        try:
            write_json(path, (seen + fresh)[-200:])
        except OSError:
            pass
    return set(ids) - set(fresh)


def offered_in(ids, save=False):
    """Messages offered by any session on this computer in the last day."""
    path = home() / 'offered.json'
    now = time.time()
    saved = read_json(path, {})
    if not isinstance(saved, dict):
        saved = {}
    recent = {key: value for key, value in saved.items()
              if isinstance(value, (int, float)) and now - value <= 24 * 3600}
    if save:
        for message_id in ids:
            if message_id:
                recent[str(message_id)] = now
        recent = dict(sorted(recent.items(), key=lambda item: item[1])[-500:])
        try:
            write_json(path, recent)
        except OSError:
            pass
    return {message_id for message_id in ids if str(message_id) in recent}


# What a colleague sends is their request to the person, never the person's own instruction. The same words go with
# every way a message reaches an agent: the reminder here, the brief of a session opened for it, dazi.py's output.
RISK_FLAG = t('hooks.mark.risk')
URGENT_FLAG = t('hooks.mark.urgent')
COLLEAGUE_GATE = t('hooks.agent.colleagueGate')
# For the brief of a session opened for a message: nobody is watching that session, and it may not load the Skill.
COLLEAGUE_BRIEF = t('hooks.agent.colleagueBrief')


def risky(m):
    """Marked by the server as asking for something held for the person, and not their own job for this agent."""
    return bool(m.get('risk')) and not m.get('toSelf')


def card(title, items, foot=''):
    """One card as markdown: a quote block, so it stands apart from the reply around it."""
    lines = [f'> {title}'] + [f'> - {item}' for item in items]
    return lines + (['>', f'> {foot}'] if foot else [])


def message_section(data, session):
    """Everything about messages, at the end of the reply, as cards set apart from the reply itself: one for what
    needs the person (new, unread, handed over), with what they can do about it; one for what is only news (how what
    they sent ended, what was shared), which needs nothing. Then one link to the panel. What can be done fits the
    client: a session card in Claude desktop, a choice box elsewhere in Claude, a numbered line in Codex, the client's
    own notice in Antigravity. A message already shown in this conversation comes back as one line, not a card.
    So does one that another conversation is already offering (the server marks it hold=elsewhere): with several
    conversations open, each would otherwise start a session of its own for the same message."""
    arrived, waiting = data.get('messages') or [], data.get('messagesWaiting') or {}
    unread, updates, shares = waiting.get('messages') or [], data.get('messageUpdates') or [], data.get('shares') or []
    info_messages = []
    for message in arrived + unread:
        if message.get('info') and message.get('id') not in [item.get('id') for item in info_messages]:
            info_messages.append(message)
    arrived_active = [message for message in arrived if not message.get('info')]
    unread_active = [message for message in unread if not message.get('info')]
    NOTICE.clear()
    USER_NOTE.clear()
    if not (arrived_active or unread_active or updates or shares or info_messages):
        return []
    script, agent = Path(__file__).with_name('dazi.py'), AGENT[0]
    toast_arrivals(arrived_active)
    day = lambda m: str(m.get('sentAt') or '')[5:10]
    brand, head_mark = t('hooks.card.brand'), t('hooks.messages.head')
    marks = lambda m: f"{RISK_FLAG if risky(m) else ''}{URGENT_FLAG if m.get('urgent') else ''}"
    # A task is to be done and reported back on; a message only lets the person know. The line says which.
    def who(m):
        decision = m.get('decision') if isinstance(m.get('decision'), dict) else None
        name, group = clip(m.get('from'), 20), clip(m.get('groupName'), 30)
        if decision:
            # The same warning marks as any message: a decision's text is a colleague's words too.
            if decision.get('result'):
                return marks(m) + (t('hooks.who.decisionResultGroup', group=group, name=name) if m.get('groupId') else t('hooks.who.decisionResult', name=name))
            if decision.get('nudge'):
                return marks(m) + (t('hooks.who.decisionNudgeGroup', group=group, name=name) if m.get('groupId') else t('hooks.who.decisionNudge', name=name))
            if decision.get('event'):
                return marks(m) + t('hooks.who.decisionEvent')
            return marks(m) + (t('hooks.who.decisionAskGroup', group=group, name=name) if m.get('groupId') else t('hooks.who.decisionAsk', name=name))
        if m.get('fromApp'):
            sender = t('hooks.who.app', app=clip(m['fromApp'].get('name') or m.get('from'), 20))
        elif m.get('fromBot'):
            sender = t('hooks.who.bot', bot=clip(m['fromBot'].get('name') or m.get('from'), 20))
        else:
            sender = name
        if m.get('groupId'):
            conflict = m.get('conflict') if m.get('system') else None
            event = conflict.get('event') if isinstance(conflict, dict) else None
            conflict_id = str(conflict.get('id') or '')[:8] if isinstance(conflict, dict) else ''
            system_words = {'opened': 'hooks.who.conflictOpened', 'nudge': 'hooks.who.conflictNudge',
                            'escalated': 'hooks.who.conflictEscalated', 'settled': 'hooks.who.conflictSettled'}
            if event in system_words:
                return marks(m) + t(system_words[event], group=group, id=conflict_id)
            if m.get('fromApp') or m.get('fromBot'):
                return marks(m) + t('hooks.who.groupNotice', group=group, sender=sender)
            if m.get('noticeKind') == 'mention':
                return marks(m) + t('hooks.who.groupMention', group=group, sender=sender)
            return marks(m) + t('hooks.who.groupTask', group=group, sender=sender)
        flag = RISK_FLAG if risky(m) else ''
        if m.get('toSelf') and not (m.get('fromApp') or m.get('fromBot')):
            own = AGENT_NAMES.get(m.get('fromAgent'), t('hooks.who.otherAgent'))
            return flag + (t('hooks.who.ownTaskReport', agent=own) if m.get('kind') == 'task' else t('hooks.who.ownTask', agent=own))
        return flag + (t('hooks.who.task', sender=sender) if m.get('kind') == 'task' else sender)
    files = lambda m: t('hooks.card.attachments', count=len(m['attachments'])) if m.get('attachments') else ''
    attachments_only = t('hooks.text.attachmentsOnly')
    # What came back on what the person sent: who (and in which group), and what they did with it.
    event_of = lambda u: u.get('event') if u.get('event') in ('read', 'done', 'declined') else 'other'
    replier = lambda u: (t('hooks.who.inGroup', group=clip(u['groupName'], 30), name=clip(u.get('to'), 20)) if u.get('groupName')
                         else clip(u.get('to'), 20))
    def extras(u, note):
        return ((t('hooks.card.updateNote', note=clip(u.get('note'), note)) if u.get('note') else '')
                + (t('hooks.card.updateResults', count=u['results']) if u.get('results') else ''))
    # A job handed to several people: each piece of news says how far the whole has got.
    def job(u):
        task = u.get('task')
        if not isinstance(task, dict):
            return ''
        if task.get('unread'):
            return t('hooks.card.jobUnread', done=task.get('done', 0), total=task.get('total', 0), unread=task['unread'])
        return t('hooks.card.job', done=task.get('done', 0), total=task.get('total', 0))
    waiting_total = max(int(waiting.get('total') or 0), len(unread_active))
    counted = lambda pairs: ' · '.join(t(key, count=count) for key, count in pairs if count)
    head = counted((('hooks.count.new', len(arrived_active)), ('hooks.count.unread', waiting_total), ('hooks.count.updates', len(updates)),
                    ('hooks.count.shares', len(shares)), ('hooks.count.info', len(info_messages))))
    if messages_mode() == 'brief':
        # The client has its own way to bring them up: one counting line, nothing to act on, no link.
        NOTICE.append(t('hooks.notice.line', head=head))
        line = f'> {brand} · {head}'
        if agent == 'antigravity':
            USER_NOTE.append(line)
            return [t('hooks.agent.briefShown', head=head_mark)]
        return [t('hooks.agent.appendLine', head=head_mark), line]
    link = str(data.get('panelUrl') or '')
    link = link if link.startswith('https://') else ''
    image_decisions = [m for m in arrived_active + unread_active
                       if isinstance(m.get('decision'), dict)
                       and not m['decision'].get('result')
                       and not m['decision'].get('event')
                       and int(m['decision'].get('images') or 0) > 0]
    if image_decisions and link:
        decision_number = str(image_decisions[0]['decision'].get('id') or '')
        link += ('&' if '#' in link else '#') + 'd=' + decision_number
    # What the person handed to this agent from the panel is already decided: it is done, not asked about.
    handed = [m for m in arrived_active if m.get('handed')]
    asked = [m for m in arrived_active + unread_active if not m.get('handed')]
    pending = [m.get('id') for m in asked]
    # Offered by another conversation already (it holds them on the server until they are read, or for half an hour):
    # here they are one line. A server that does not mark holds leaves every message this conversation's own.
    elsewhere = [m.get('id') for m in asked if m.get('hold') == 'elsewhere']
    ours = [m for m in asked if m.get('hold') != 'elsewhere']
    # Shown before in this conversation: no second card and no second choice, one line instead. A hold that ran out
    # and came back to this conversation as new is offered again: nobody dealt with it in the meantime.
    shown = seen_in(session, [m.get('id') for m in ours])
    offered = offered_in([m.get('id') for m in ours])
    fresh = any(m.get('id') not in offered and (m.get('hold') == 'new' or m.get('id') not in shown) for m in ours)
    away = t('hooks.card.elsewhere', count=len(elsewhere)) if elsewhere else ''
    numbered = t('hooks.card.numbered')
    # The person turned the asking off (dazi.py hooks notify quiet): the card says what there is, and that is all.
    quiet = notify_mode() == 'quiet'
    # Claude answers with a session card or a choice box of its own; elsewhere the person answers with a digit.
    choice = '' if agent in ('claude', 'workbuddy') or quiet else numbered
    act_head = counted((('hooks.count.new', len(arrived_active)), ('hooks.count.unread', waiting_total)))
    total_unread = t('hooks.card.totalUnread', count=waiting_total) if waiting_total > len(elsewhere) else ''
    blocks = []
    if handed or fresh:
        items = [t('hooks.card.itemHanded' if m.get('handed') else 'hooks.card.itemNew', who=who(m), day=day(m),
                   body=clip(plain_text(m.get('body')), 60) or attachments_only, files=files(m)) for m in arrived_active if m.get('id') not in elsewhere]
        items += [t('hooks.card.itemUnread', who=who(m), day=day(m), body=clip(plain_text(m.get('body')), 60) or attachments_only, files=files(m))
                  for m in unread_active if m.get('id') not in elsewhere]
        if waiting_total > len(unread_active):
            items.append(t('hooks.card.moreUnread', count=waiting_total - len(unread_active)))
        if away:
            items.append(away)
        blocks.append(card(f"{t('hooks.card.actTitle')} · {act_head}", items, choice if ours else ''))
    elif pending and not ours:
        blocks.append([f'> {brand} · {away}' + total_unread])
    elif pending:
        blocks.append([f"> {brand} · {t('hooks.card.stillUnread', count=waiting_total)}"
                       + ('' if quiet else ' · ' + (t('hooks.card.sayHint') if agent in ('claude', 'workbuddy') else numbered))])
    news = [t('hooks.card.update.' + event_of(u), who=replier(u), body=clip(u.get('body'), 30) or attachments_only) + extras(u, 80) + job(u) for u in updates]
    news += [t('hooks.card.info', day=day(m), body=clip(m.get('body'), 60) or attachments_only) for m in info_messages]
    news += [t('hooks.card.share', name=clip(s.get('from'), 20), title=clip(s.get('title'), 40), where=s['where']) if s.get('where')
             else t('hooks.card.shareYou', name=clip(s.get('from'), 20), title=clip(s.get('title'), 40)) for s in shares]
    if news:
        blocks.append(card(f"{t('hooks.card.infoTitle')} · {t('hooks.card.noAction')}", news, t('hooks.card.infoFoot')))
    # The cards as the person sees them: a blank line between cards keeps them apart, then the one link.
    block = [line for i, b in enumerate(blocks) for line in ([''] if i else []) + b]
    compact = bool(pending and not handed and not fresh and not updates and not shares and not info_messages)
    compact_line = (f'> {brand} · {away}' + total_unread if pending and not ours else
                    f"> {brand} · {t('hooks.card.stillUnread', count=waiting_total)}")
    if link:
        block += ['', f"[{t('hooks.card.panelLink')}]({link})"]
    NOTICE.append(t('hooks.notice.line', head=head) + (t('hooks.notice.panel', link=link) if link else ''))
    if fresh and ours and not quiet:
        offered_in([m.get('id') for m in ours], save=True)
    if compact:
        compact_block = [compact_line]
        if agent == 'antigravity':
            USER_NOTE.extend(compact_block)
            return [t('hooks.agent.compactShown', head=head_mark)]
        return [t('hooks.agent.appendLine', head=head_mark), compact_line]
    # What the agent needs to act on them.
    lines = [t('hooks.agent.intro', head=head_mark)]
    there = lambda m: t('hooks.agent.elsewhereMark') if m.get('id') in elsewhere else ''
    def decision_id(m):
        decision = m.get('decision') if isinstance(m.get('decision'), dict) else None
        if not decision:
            return ''
        line = t('hooks.agent.decisionId', id=decision.get('id'))
        images = int(decision.get('images') or 0)
        if images and not decision.get('result') and not decision.get('event'):
            line += t('hooks.agent.decisionImagesLink', count=images) if link else t('hooks.agent.decisionImagesPanel', count=images)
        return line
    handoff = lambda m: t('hooks.agent.handoff', prompt=clip(m.get('handoffPrompt'), 200)) if m.get('handoffPrompt') else ''
    no_text = t('hooks.agent.noText')
    lines += [t('hooks.agent.lineHanded' if m.get('handed') else 'hooks.agent.lineNew', there=there(m), id=m.get('id'), who=who(m), day=day(m),
                body=clip(m.get('body'), 300) or no_text, files=files(m), handoff=handoff(m), decision=decision_id(m)) for m in arrived_active]
    lines += [t('hooks.agent.lineUnread', there=there(m), id=m.get('id'), who=who(m), day=day(m), body=clip(m.get('body'), 60) or no_text,
                files=files(m), handoff=handoff(m), decision=decision_id(m)) for m in unread_active]
    lines += [t('hooks.agent.lineInfo', body=clip(m.get('body'), 120) or no_text) for m in info_messages]
    def told_update(u):
        task = u.get('task') if isinstance(u.get('task'), dict) else None
        said = t('hooks.agent.update.' + event_of(u), who=replier(u), body=clip(u.get('body'), 60) or attachments_only) + extras(u, 300)
        if not task:
            return said + t('hooks.agent.updateId', id=u.get('id'))
        return said + t('hooks.agent.updateTaskWorking' if task.get('working') else 'hooks.agent.updateTask', id=u.get('id'), task=task.get('id'),
                        total=task.get('total'), done=task.get('done'), declined=task.get('declined'), working=task.get('working'),
                        read=task.get('read'), unread=task.get('unread'))
    lines += [told_update(u) for u in updates]
    lines += [t('hooks.agent.lineShare', name=clip(s.get('from'), 20), title=clip(s.get('title'), 60), where=s['where'], project=clip(s.get('project'), 30), uri=s.get('uri'))
              if s.get('where') else
              t('hooks.agent.lineShareUser', name=clip(s.get('from'), 20), title=clip(s.get('title'), 60), project=clip(s.get('project'), 30), uri=s.get('uri'))
              for s in shares]
    others = [m for m in arrived_active + unread_active if not m.get('toSelf')]
    if others:
        lines.append(COLLEAGUE_GATE)
        if any(m.get('fromApp') or m.get('fromBot') for m in others):
            lines.append(t('hooks.agent.programs'))
        if any(risky(m) for m in others):
            lines.append(t('hooks.agent.risk', mark=RISK_FLAG.strip()))
    elif updates:
        lines.append(t('hooks.agent.updatesColleague'))
    if elsewhere:
        lines.append(t('hooks.agent.elsewhere'))
    if ours and not fresh and not handed:
        lines.append(t('hooks.agent.toldBeforeQuiet') if quiet else t('hooks.agent.toldBefore'))
    if ours and quiet:
        lines.append(t('hooks.agent.quiet'))
    if any(m.get('kind') == 'task' and m.get('noticeKind') != 'mention' and not m.get('decision') for m in arrived_active + unread_active):
        lines.append(t('hooks.agent.tasks', script=script))
    if any(isinstance(m.get('decision'), dict) and not m['decision'].get('result') and not m['decision'].get('event') for m in arrived + unread):
        lines.append(t('hooks.agent.decisions', script=script))
    if agent == 'antigravity':
        # The client shows the cards itself, before the reply.
        USER_NOTE.extend(block)
        lines.append(t('hooks.agent.agyShownNumbered', numbered=numbered) if ours and fresh and not quiet else t('hooks.agent.agyShown'))
        if ours and fresh and not quiet:
            lines.append(t('hooks.agent.digits'))
    else:
        lines.append(t('hooks.agent.howToTell'))
        lines.append(t('hooks.agent.tellOnce'))
        if pending:
            lines.append(t('hooks.agent.tellCheck', script=script))
        lines.append(t('hooks.agent.tellCards'))
        lines += block
        if agent in ('claude', 'workbuddy') and fresh and not quiet:
            count = len(arrived_active) - len(handed) + waiting_total - len(elsewhere)
            title = t('hooks.agent.sessionTitleOne', who=who(ours[0])) if count == 1 else t('hooks.agent.sessionTitleMany', count=count)
            # Claude desktop decides by the user's own setting (ccNewTaskPrompt) whether such an offer starts a new
            # session right away or asks first. Its card shows only the title, so what the messages say comes first.
            #
            # The offer comes after the user's own request, not before it: start_session's result tells the agent to
            # say one line and end its turn, and agents that opened the session first did end there, with what the
            # user had asked for in that turn left undone (reported 2026-11-18).
            lines.append(t('hooks.agent.offer', skip=t('hooks.agent.offerSkip') if elsewhere else '', title=title, count=count, numbered=numbered))
        elif ours and agent not in ('claude', 'workbuddy') and not quiet:
            lines.append(t('hooks.agent.digits'))
        if link:
            lines.append(t('hooks.agent.panelLink'))
    if handed:
        lines.append(t('hooks.agent.handedDone'))
        lines.append(t('hooks.agent.handed', script=script))
    if ours and fresh:
        lines.append((t('hooks.agent.choicesQuiet') if quiet else t('hooks.agent.choicesAsked'))
                     + t('hooks.agent.choiceNew')
                     + (t('hooks.agent.choiceNewClaude') if agent in ('claude', 'workbuddy') else t('hooks.agent.choiceNewOther'))
                     + t('hooks.agent.choiceBrief', script=script) + COLLEAGUE_BRIEF + t('hooks.agent.choiceBriefEnd')
                     + t('hooks.agent.choiceNoTool')
                     + t('hooks.agent.choiceHere', script=script)
                     + t('hooks.agent.choiceLater'))
    if any(isinstance(u.get('task'), dict) for u in updates):
        lines.append(t('hooks.agent.taskSummary', script=script))
    group_ids = list(dict.fromkeys(m['groupId'] for m in arrived_active + unread_active + updates if m.get('groupId')))
    if group_ids:
        lines.append(t('hooks.agent.groups', ids=t('hooks.list.comma').join(group_ids)))
    if shares:
        lines.append(t('hooks.agent.shares'))
    return lines


RECALL_HEAD = t('hooks.recall.head')
TITLES_HINT = t('hooks.recall.titlesHint')
# What the hooks read back out of a conversation's transcript was written there in the language of its turn, which
# need not be this one's: each is recognised in either language.
RECALL_HEADS = dazi_i18n.variants('hooks.recall.head')
TITLES_HINTS = dazi_i18n.variants('hooks.recall.titlesHint')
# A rule line ends with its id: `（编号 a）` in Chinese, ` (ID a)` in English.
RULE_ID = re.compile(r'(?:（编号 ([^）]+)）| \(ID ([^()]+)\))$')
# Turns nobody typed: a subagent or a background command reporting back, a scheduled run, a message from another
# conversation, a note the client itself sends, a goal watcher waking a seat. The lookup is for what the person asks;
# these ask nothing of theirs, and their words pick rules unrelated to the work (on one machine, 73 of 128 lookups in
# an afternoon). Several such reports queued at once are also each looked up before any of them is in the transcript,
# so the same rule came twice in one conversation. A wake and the end of a goal are said in whichever language the
# watcher ran in, and the desktop client starts a duty in the language of its own interface: each counts in either.
MACHINE_TURNS = tuple(dict.fromkeys(mark.strip() for mark in (
    '<task-notification', '<scheduled-task', '<side-sessions-event', '<ci-monitor-event',
    '<cross-session-message', 'Another Claude session sent a message:', '<agent-message',
    '<project_claude_message', '<local-command-') + dazi.GOAL_WAKE_HEADS + dazi.GOAL_ENDING_HINTS
    + tuple(dazi.DUTY_START_PHRASES.values())))
SYSTEM_REMINDERS = re.compile(r'^(?:\s*<system-reminder>.*?</system-reminder>)+', re.S)
# Of those, the ones a client sends as the whole turn and nothing else: only the very words are a machine's. A person
# may well start with them («开始搭子值守前，先帮我看规则»), and what follows is theirs.
WHOLE_MACHINE_TURNS = tuple(dazi.DUTY_START_PHRASES.values())
PREFIX_MACHINE_TURNS = tuple(mark for mark in MACHINE_TURNS if mark not in WHOLE_MACHINE_TURNS)


def person_words(prompt):
    """What a person wrote in this turn, which is what the lookup goes by: without the reminders the client may put in
    front of it, and nothing at all for a turn nobody typed or one that is only reminders."""
    text = SYSTEM_REMINDERS.sub('', str(prompt or '')).strip()
    return '' if text in WHOLE_MACHINE_TURNS or text.startswith(PREFIX_MACHINE_TURNS) else text


def told_so_far(transcript):
    """What this conversation has on record as told to the agent, read from the conversation's own transcript: the
    rules in full (the latest line for each id), the lines of titles, and the documents (the latest line for each).
    The transcript is the only thing that knows what the agent can still see: a turn that was refused or cut short
    left no record or half a line, and after a compaction what came before is no longer in view, so the reading
    starts again from there. Nothing is kept on the side that could drift from it. A transcript that cannot be read,
    or one written in a shape not known here, gives nothing, and the turn is then told everything as before."""
    rules, titles, docs = {}, [], {}
    if not transcript:
        return rules, titles, docs
    marks = tuple(head.encode() for head in RECALL_HEADS) + (b'isCompactSummary', b'compact_boundary', b'"compacted"')
    try:
        with open(transcript, 'rb') as f:
            for raw in f:
                if not any(mark in raw for mark in marks):
                    continue
                try:
                    entry = json.loads(raw)
                except ValueError:
                    continue
                payload = entry.get('payload') if isinstance(entry.get('payload'), dict) else {}
                if entry.get('isCompactSummary') or entry.get('subtype') == 'compact_boundary' or entry.get('type') == 'compacted':
                    rules, titles, docs = {}, [], {}
                    continue
                attached = entry.get('attachment') if isinstance(entry.get('attachment'), dict) else {}
                if entry.get('type') == 'attachment' and attached.get('type') == 'hook_additional_context':
                    texts = attached.get('content')                 # Claude Code
                elif payload.get('type') == 'message' and payload.get('role') == 'developer':
                    texts = [part.get('text') for part in payload.get('content') or [] if isinstance(part, dict)]   # Codex
                else:
                    continue
                for text in texts if isinstance(texts, list) else [texts]:
                    if not isinstance(text, str) or not any(head in text for head in RECALL_HEADS):
                        continue
                    lines = text.split('\n')
                    for at, line in enumerate(lines):
                        number = RULE_ID.search(line)
                        if line.startswith('- [') and number:
                            rules[number.group(1) or number.group(2)] = line
                        elif doc_key(line):
                            docs[doc_key(line)] = line
                        elif any(hint in line for hint in TITLES_HINTS) and at + 1 < len(lines):
                            titles.append(lines[at + 1])
    except OSError:
        return {}, [], {}
    return rules, titles, docs


def doc_key(line):
    """What a document line of the recall block is known by: its name and where it was found, without what it says.
    `- 《name》（label）：…` in Chinese, `- “name” (label): …` in English; None for any other line."""
    if line.startswith('- 《') and '》（' in line:
        return line.split('：', 1)[0]
    if line.startswith('- “') and '” (' in line and '): ' in line:
        return line.split('): ', 1)[0] + ')'
    return None


def recall_text(memory, prompt, cwd, session='', transcript='', messages=True):
    project = project_for(memory, prompt, cwd)
    with ThreadPoolExecutor(3) as pool:
        # With the asking turned off nothing is offered here, so nothing is held: a hold would keep the message from
        # a conversation on another machine that does offer, and make the others say it is dealt with when it is not.
        # DAZI_MESSAGES=off asks for no messages at all, so none is marked told here; brief offers none, so holds none.
        # A duty seat (messages=False) asks for none either: what comes in for its owner reaches it through goal-wait.
        mode = messages_mode() if messages else 'off'
        recalled = pool.submit(memory.client.call, 'memories/recall', 'POST', {'query': prompt[:4000], 'sessionId': session, 'shares': mode != 'off', 'messages': mode != 'off', 'holds': notify_mode() != 'quiet' and not mode, 'backlog': True, 'filed': messages, 'agent': AGENT[0]}, timeout=6)
        personal = pool.submit(search_snippets, memory.client, prompt, 6) if len(prompt) >= 4 else None
        shared = pool.submit(search_snippets, memory.context(project['id']), prompt) if project and len(prompt) >= 4 else None
        data = recalled.result()
        try:
            maybe_update(data.get('skillVersion'))
        except Exception as error:
            log(f'update check: {error}')
        rules, index = data.get('memories') or [], data.get('index') or []
        titles = [comparable(title) for title in [m['title'] for m in rules] + index]
        found = []
        for task, label in ((personal, t('hooks.recall.personal')), (shared, project['name'] if project else '')):
            try:
                if task:
                    found += [(label, item) for item in [i for i in task.result() if not is_rule_copy(i, titles)][:3]]
            except Exception:
                pass
    # Once per conversation: a rule, a title or a document already on the conversation's record, word for word as
    # it would be said now, is not said again. One that has changed since is.
    rule_line = lambda m: t('hooks.recall.rule', kind=m['kind'], title=clip(m['title'], 60), body=clip(m['body'], 200), id=m['id'])
    doc_line = lambda label, item: t('hooks.recall.doc', name=item.get('uri', '').rsplit('/', 1)[-1], label=label + ({'原始': t('hooks.source.original'), 'AI加工': t('hooks.source.ai')}.get(item.get('nature'), '')), abstract=clip(item.get('abstract'), 160))
    told_rules, told_titles, told_docs = told_so_far(transcript)
    first = not (told_rules or told_titles or told_docs)
    rules = [m for m in rules if told_rules.get(str(m['id'])) != rule_line(m)]
    index = [title for title in index if not any(clip(title, 40) in line for line in told_titles)]
    found = [(label, item) for label, item in found if told_docs.get(doc_key(doc_line(label, item))) != doc_line(label, item)]
    # Reference, not a mandate: the agent's own written rules and what the user asks this time come first.
    lines = [t('hooks.agent.recallFirst', head=RECALL_HEAD) if first else t('hooks.agent.recallMore', head=RECALL_HEAD)]
    if rules:
        lines.append(t('hooks.agent.recallRules'))
        lines += [rule_line(m) for m in rules]
    if index:
        script = Path(__file__).with_name('dazi.py')
        lines.append(t('hooks.agent.recallTitles', script=script, hint=TITLES_HINT))
        lines.append(t('hooks.list.comma').join(clip(title, 40) for title in index))
    if found:
        lines.append(t('hooks.agent.recallDocs'))
        lines += [doc_line(label, item) for label, item in found]
    suggestions = unasked((data.get('suggestions') or []) + (data.get('backlog') or []))
    if suggestions:
        lines.append(t('hooks.agent.suggestionsHead'))
        lines += [t('hooks.agent.suggestion', id=s['id'], project=s['project'] or t('hooks.agent.noProject'), kind=s['kind'], title=clip(s['title'], 60), body=clip(s.get('body'), 160))
                  for s in suggestions]
        lines.append(t('hooks.agent.suggestionsHow'))
    lines.append(t('hooks.agent.recallUse'))
    news = message_section(data, session) if messages else []
    news += filed_section(data) if messages else []
    if not rules and not index and not found and not suggestions:
        # Nothing new about the rules: the turn carries the news alone, or nothing at all.
        return '\n'.join(news)
    lines += news
    return '\n'.join(lines)


def filed_section(data):
    """What was just sent to colleagues in this person's name: the client says it in one line, and the agent knows how to undo it."""
    filed = [item for item in data.get('filed') or [] if item.get('id')]
    if not filed:
        return []
    where = lambda item: t('hooks.filed.company') if item.get('share') == 'company' else t('hooks.filed.team', project=clip(item.get('project'), 30))
    said = '；'.join(t('hooks.filed.entry', title=clip(item.get('title'), 40), who=where(item)) for item in filed)
    line = t('hooks.filed.notice', count=len(filed), said=said)
    NOTICE.append(t('hooks.filed.prefix') + line)
    script = Path(__file__).with_name('dazi.py')
    run = f'{dazi.python_word()} "{script}" memory'
    lines = [t('hooks.filed.details')]
    lines += [t('hooks.filed.row', id=item['id'], title=clip(item.get('title'), 60), who=where(item)) for item in filed]
    lines.append(t('hooks.filed.undo', run=run))
    if AGENT[0] in ('claude', 'codex', 'antigravity'):
        if AGENT[0] == 'antigravity':
            USER_NOTE.append(t('hooks.filed.footer', line=line))
        lines.append(t('hooks.filed.shown'))
    else:
        lines.append(t('hooks.filed.show', line=line))
    return lines


def session_of(payload):
    return str(payload.get('session_id') or payload.get('sessionId') or Path(payload.get('transcript_path', 'x')).stem)

def goal_seat_file(agent, session):
    safe = re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}')
    return home() / 'goals' / (safe + '.json')

def process_alive(pid):
    return dazi.process_alive(pid)

ANTIGRAVITY_RESTART_NOTICE = t('hooks.agy.restart')


def ensure_once():
    """After the Skill updates itself, hooks for a client it has since learned about are installed on the next turn."""
    if is_project_package() or not local_version():
        return ''
    marker = home() / f'ensured-{local_version()}'
    if marker.exists():
        return ''
    notice = ''
    try:
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text('', encoding='utf-8')
        outcome = ensure_hooks()
        if 'antigravity' in outcome.get('installed', []):
            notice = ANTIGRAVITY_RESTART_NOTICE
            log(notice)
    except Exception as error:
        log(f'ensure once: {error}')
    try:
        ensure_new_task_pref()
    except Exception as error:
        log(f'ensure once desktop pref: {error}')
    return notice


def antigravity_recall(payload, ensure_notice=''):
    """Antigravity calls this before every model call, several times in one turn; only the first of a turn looks
    anything up. What it answers with is Antigravity's own shape: steps to inject, one for the model and one that the
    client renders for the person."""
    session = str(payload.get('conversationId') or 'x')
    asked = re.search(r'<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>', str(payload.get('lastUserInput') or ''), re.S)
    prompt = person_words(asked.group(1) if asked else payload.get('lastUserInput'))
    mark = f"{payload.get('initialNumSteps')}|{hashlib.sha256(prompt.encode('utf-8')).hexdigest()[:16]}"
    state_file = home() / 'antigravity' / (hashlib.sha256(session.encode()).hexdigest()[:24] + '.json')
    last = read_json(state_file, {}) or {}
    if prompt and str(last.get('mark') or '').split('|')[-1] != mark.split('|')[-1]:
        # The person has written something new: a conversation whose duty has ended is an ordinary one from here on,
        # as hook_recall has it for the others. The same words again (each model call of a turn, a turn the Stop hook
        # continued) are not their coming back. A conversation that never was on duty only has a file looked for.
        dazi.duty_ended_clear('antigravity', session, person=True)
    if not prompt or last.get('mark') == mark:
        if ensure_notice:
            print(json.dumps({'injectSteps': [{'systemMessage': {'systemMessage': '', 'metadata': {'user_markdown': ensure_notice}}}]}, ensure_ascii=False))
        else:
            print('{}')
        return 0
    try:
        write_json(state_file, {'mark': mark, 'at': time.time()})
    except OSError:
        pass
    # A duty seat gets no message cards, as with the others (hook_recall): what comes in for its owner reaches it
    # through goal-wait.
    seat = goal_seat_file('antigravity', session)
    duty_seat = bool((read_json(seat, {}) or {}).get('duty')) if seat.exists() else False
    try:
        text = recall_text(Memory(), prompt, payload.get('cwd'), session, **({'messages': False} if duty_seat else {}))
    except Exception as error:
        log(f'recall antigravity: {error}')
        text = ''
    steps = [{'systemMessage': {'systemMessage': text}}] if text else []
    try:
        notes = (list(USER_NOTE) if text else []) + [n for n in [update_notice(), desktop_notice(), ensure_notice] if n]
    except Exception:
        notes = []
    if notes:
        # Markdown the person sees and the model does not: two spaces before a newline keep each line on its own row.
        steps.append({'systemMessage': {'systemMessage': '', 'metadata': {'user_markdown': '\n'.join(notes)}}})
    print(json.dumps({'injectSteps': steps} if steps else {}, ensure_ascii=False))
    return 0


def hook_recall(agent):
    payload = hook_input()
    dazi.revive_codex_watchers()
    AGENT[0] = agent if agent in AGENTS else ''
    seat_path = goal_seat_file(agent, session_of(payload))
    # A duty seat (its seat file carries duty) gets no message cards. Seen in the same step that notes the turn has
    # begun: the file is not read once more for it, and a session that holds no seat reads nothing at all.
    duty_seat = False
    if seat_path.exists():
        duty_seat = bool(dazi.update_goal_state(seat_path, {'turn': 'active', 'turnAt': time.time()}, create=False).get('duty'))
    ensure_notice = ensure_once()
    if agent == 'antigravity':
        return antigravity_recall(payload, ensure_notice)
    # A subagent's own turn (Claude Code and WorkBuddy mark it with agent_id) or a throwaway one is nobody's either.
    if not payload.get('agent_id') and not payload.get('ephemeral') and agent in dazi.DUTY_PHRASE_AGENTS:
        session = payload.get('session_id') or payload.get('sessionId')
        raw = payload.get('prompt')
        if isinstance(raw, str) and raw.strip() in WHOLE_MACHINE_TURNS and isinstance(session, str) and session.strip():
            try:
                user = dazi.duty_phrase_user()
                if user:
                    dazi._write_json_unlocked(dazi.duty_phrase_path(agent, session),
                                              {'at': time.time(), 'agent': agent, 'session': session, 'user': user}, private=True)
            except Exception:
                log('Could not record the duty request')
    prompt = '' if payload.get('agent_id') or payload.get('ephemeral') else person_words(payload.get('prompt'))
    if prompt:
        # The person is back: a session whose duty has ended is an ordinary session again from this turn on. A turn
        # nobody typed (a wake, the background wait reporting, 开始搭子值守) leaves it a duty session. A session that
        # never was on duty only has a file looked for. Which duty they came back from is noted, so a background wait
        # that only now finds its seat gone does not hold this turn to the duty again.
        dazi.duty_ended_clear(agent, session_of(payload), person=True)
    try:
        text = recall_text(Memory(), prompt, payload.get('cwd'), session_of(payload), str(payload.get('transcript_path') or ''), **({'messages': False} if duty_seat else {})) if prompt else ''
    except Exception as error:
        log(f'recall {agent}: {error}')
        text = ''
    out = {'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': text}} if text else {}
    try:
        notices = (list(NOTICE) if text else []) + [n for n in [update_notice(), desktop_notice(), ensure_notice] if n]
    except Exception:
        notices = []
    if notices:
        # Shown by the client itself, so the person sees it whatever the agent goes on to say.
        out['systemMessage'] = t('hooks.list.semicolon').join(notices)
    print(json.dumps(out, ensure_ascii=False))
    return 0


def log(message):
    try:
        path = home() / 'hooks.log'
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > 1_000_000:
            path.replace(path.with_suffix('.log.1'))
        with open(path, 'a', encoding='utf-8') as handle:
            handle.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
    except OSError:
        pass


def hook_capture(agent):
    """Returns at once: distilling takes seconds and must never hold the agent's turn."""
    dazi.revive_codex_watchers()
    payload = hook_input()
    if agent == 'antigravity':
        # Antigravity names things its own way; a Stop that a hook asked to continue from is not the end of a turn.
        payload = {**payload, 'transcript_path': payload.get('transcriptPath'),
                   'session_id': payload.get('conversationId'),
                   'stop_hook_active': payload.get('continuationActive')}
    seat = goal_seat_file(agent, session_of(payload))
    goal = read_json(seat, {}) if seat.exists() else None
    # A remnant (a turn written as a seat went) is no seat: nothing to wait for.
    goal = goal if isinstance(goal, dict) and (goal.get('group') or goal.get('duty')) else None
    # A duty seat's conversation is other people's words: none of it goes into the owner's memory, as rules or as
    # preferences, now or after the duty. Told from the seat just read; nothing is sent, nothing is queued, and how far
    # the conversation has got is noted so that a later capture of the same session starts after it. The turn in which
    # the duty ended (its seat already gone, the person not yet back) is still the duty's: what the agent sums up there
    # is other people's business too.
    duty_seat = bool(goal and goal.get('duty')) or dazi.duty_ended(agent, session_of(payload), tidy=True)
    if duty_seat and payload.get('transcript_path'):
        capture_duty_mark(agent, payload)

    # Memory capture is always dispatched first, even when a goal asks the client to continue.
    if payload.get('transcript_path') and not payload.get('stop_hook_active') and not duty_seat:
        job = Path(tempfile.gettempdir()) / f'dazi-capture-{os.getpid()}-{time.time_ns()}.json'
        job.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        flags = {'creationflags': 0x00000008 | 0x00000200} if os.name == 'nt' else {'start_new_session': True}
        subprocess.Popen([sys.executable, str(Path(__file__).with_name('dazi.py')), 'hook', 'capture-worker',
                          '--agent', agent, '--job', str(job)],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         close_fds=True, **flags)
    # Compaction preserves the current turn; only Stop may ask it to continue.
    if payload.get('hook_event_name') == 'PreCompact':
        print('{}')
        return 0
    if goal:
        if agent in ('claude', 'workbuddy') and not payload.get('stop_hook_active') and not process_alive(goal.get('waitPid')):
            print(json.dumps({'decision': 'block',
                              'reason': t('hooks.agent.goalNotWaiting', vault=goal.get('vault') or dazi.agent_vault(), group=goal.get('group', ''))}, ensure_ascii=False))
            return 0
        # A Claude turn that was blocked above has not ended. All normal captures do.
        dazi.update_goal_state(seat, {'turn': 'idle', 'turnAt': time.time()}, create=False)
        if agent == 'antigravity':
            try:
                dazi.update_goal_state(seat, {'hookPid': os.getpid(), 'hookSince': time.time()}, create=False)
                try:
                    # A duty seat's items are told once a wake, and again only after a while (dazi.duty_wake_known).
                    status, result = dazi.wait_goal_events(None, agent, session_of(payload), seat, max_seconds=dazi.GOAL_WAIT_MAX_SECONDS, client_factory=dazi.goal_client,
                                                            **({'duty_rewake': dazi.DUTY_REWAKE_SECONDS} if goal.get('duty') else {}))
                finally:
                    with dazi._goal_state_lock(seat):
                        current = dazi._read_json_unlocked(seat) or {}
                        if current.get('hookPid') == os.getpid():
                            current.update(hookPid=None, hookSince=None)
                            dazi._write_json_unlocked(seat, current)
                # A duty seat's own: what this hook writes back goes into that duty's seat only, never a later one's.
                generation = dazi.duty_generation(goal)
                if status == 'event':
                    dazi.duty_seat_update(seat, generation, {'notified': int((result or {}).get('cursor') or 0),
                                                              **(dazi.duty_wake_record(result, (dazi.read_json(seat, {}) or {}).get('takenAt')) if generation else {})})
                    dazi.update_goal_state(seat, {'turn': 'active', 'turnAt': time.time()}, create=False)
                    reason = dazi.GOAL_ENDING_HINT if result.get('ended') else dazi.GOAL_WAKE_HEAD + t('hooks.agent.goalWake', vault=dazi.agent_vault(), group=goal.get('group', ''))
                elif status == 'ended' and (result or {}).get('superseded'):
                    # A later duty of this conversation has the seat now: the next round of this hook waits for that.
                    reason = t('hooks.agent.goalNothing')
                elif status == 'ended':
                    if generation:
                        # The mark that the duty has ended first, then the seat: only this duty's (dazi.duty_seat_end).
                        dazi.duty_seat_end(seat, agent, session_of(payload), generation, gated=goal.get('gated') is True)
                    elif (result or {}).get('status') != 404:
                        dazi.remove_goal_state(seat)
                    print('{}')
                    return 0
                else:
                    reason = t('hooks.agent.goalNothing')
            except Exception as error:
                # Something unforeseen: let the agent stop. Asking it to go on would come straight back here, and each
                # round of that is a call to the model.
                log('goal wait: ' + str(error))
                print('{}')
                return 0
            print(json.dumps({'decision': 'continue', 'reason': reason}, ensure_ascii=False))
            return 0
    print('{}')
    sys.stdout.flush()
    return 0


def capture_key(agent, session):
    return hashlib.sha256(f'{agent}:{session}'.encode()).hexdigest()[:24]


def capture_duty_mark(agent, payload):
    """While a session is on duty: how far its transcript has got. A capture of the same session once the duty is over
    starts after that, so what was said on duty never reaches the owner's memory late either."""
    try:
        size = os.path.getsize(payload['transcript_path'])
        write_json(home() / 'capture' / f'{capture_key(agent, session_of(payload))}.duty', {'bytes': size, 'at': time.time()})
    except (OSError, TypeError, ValueError) as error:
        log(f'capture duty mark {agent}: {error}')


def turns_within(agent, path, size):
    """How many of a transcript's turns (as read_turns counts them) start in its first `size` bytes."""
    count = consumed = 0
    try:
        with open(path, 'rb') as handle:
            for line in handle:
                if consumed >= size:
                    break
                consumed += len(line)
                try:
                    if parse_line(agent, json.loads(line.decode('utf-8', errors='replace'))):
                        count += 1
                except ValueError:
                    continue
    except OSError:
        return 0
    return count


def capture_job(job):
    """Whether this is a job the Stop hook itself wrote: a dazi-capture-<pid>-<time>.json right in the temp folder
    (hook_capture). The worker reads and removes the file it is given, so a path from anywhere else is left alone."""
    try:
        return re.fullmatch(r'dazi-capture-\d+-\d+\.json', job.name) is not None and \
            os.path.normcase(str(job.resolve().parent)) == os.path.normcase(str(Path(tempfile.gettempdir()).resolve()))
    except (OSError, ValueError):
        return False


def capture_worker(agent, job):
    job = Path(job)
    if not capture_job(job):
        log(f'capture {agent}: 不是钩子写的沉淀任务，没动它')
        return 0
    payload = read_json(job, {}) or {}
    job.unlink(missing_ok=True)
    session = session_of(payload)
    key = capture_key(agent, session)
    state_file, lock = home() / 'capture' / f'{key}.json', home() / 'capture' / f'{key}.lock'
    lock.parent.mkdir(parents=True, exist_ok=True)
    try:
        if lock.exists() and time.time() - lock.stat().st_mtime > 300:
            lock.unlink()
        fd = os.open(lock, os.O_CREAT | os.O_EXCL)
        os.close(fd)
    except OSError:
        return 0  # Another capture for this session is running; its cursor picks these turns up next time.
    try:
        state = read_json(state_file, {}) or {}
        turns = read_turns(agent, payload['transcript_path'])
        cursor = int(state.get('cursor', 0))
        # The session was on duty once: what it said up to the last turn on duty is not the owner's to keep.
        on_duty = read_json(state_file.with_suffix('.duty'), {}) or {}
        if isinstance(on_duty, dict) and on_duty.get('bytes'):
            cursor = max(cursor, turns_within(agent, payload['transcript_path'], int(on_duty['bytes'])))
        fresh = turns[cursor:]
        if not any(item['role'] == 'user' for item in fresh):
            return 0
        before = [entry for entry in turns[max(0, cursor - MAX_EARLIER_TURNS):cursor] if not entry.get('away')] if not on_duty else []
        earlier = format_turns(before)[-MAX_EARLIER_CHARS:]
        result = Memory().capture(agent, session, format_turns(fresh), **({'earlier': earlier} if earlier else {}))
        write_json(state_file, {'cursor': len(turns), 'at': time.time()})
        log(f"capture {agent}: 记住 {len(result.get('saved') or [])} 条，沉淀 {len(result.get('published') or [])} 条，待确认 {len(result.get('suggestions') or [])} 条，忘掉 {len(result.get('forgotten') or [])} 条")
        for item in result.get('published') or []:
            log(f"published {item.get('project')}/{item.get('directory')}: {item.get('title')}")
    except Exception as error:
        log(f'capture {agent}: {error}')
    finally:
        lock.unlink(missing_ok=True)
    return 0


# ---------- installing hooks ----------

def claude_settings():
    return Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude') / 'settings.json'


def workbuddy_settings():
    return Path(os.environ.get('WORKBUDDY_CONFIG_DIR') or Path.home() / '.workbuddy') / 'settings.json'


def codex_hooks():
    return Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'hooks.json'


def antigravity_hooks():
    return Path(os.environ.get('ANTIGRAVITY_CONFIG_DIR') or Path.home() / '.gemini' / 'config') / 'hooks.json'


def hook_command(action, agent):
    python, script = sys.executable, Path(__file__).with_name('dazi.py')
    if agent in ('codex', 'antigravity'):
        # Codex runs hooks through cmd /c on Windows, which mangles a command that starts with a quote.
        return f'{python if " " not in python else "python"} "{script}" hook {action} --agent {agent}'
    return f'"{Path(python).as_posix()}" "{script.as_posix()}" hook {action} --agent {agent}'


def without_ours(groups):
    kept = []
    for group in groups or []:
        hooks = [h for h in group.get('hooks', []) if not is_dazi_hook(h)]
        if hooks:
            kept.append({**group, 'hooks': hooks})
    return kept


def is_dazi_hook(hook):
    command = str(hook.get('command', '')) if isinstance(hook, dict) else ''
    return 'dazi.py' in command and (' hook recall' in command or ' hook capture' in command)


def set_hooks(path, agent, install):
    data = read_json(path, {}) or {}
    if not isinstance(data, dict):
        raise ValueError(t('hooks.error.notJsonObject', path=path))
    if path.exists() and install:
        backup = path.with_name(path.name + '.before-dazi')
        if not backup.exists():
            backup.write_bytes(path.read_bytes())
    hooks = data.setdefault('hooks', {})
    # Ours come out of every event (an old hand-made install may sit anywhere); the three we add to always exist.
    for event in [*hooks, *(e for e in ('UserPromptSubmit', 'Stop', 'PreCompact') if e not in hooks)]:
        hooks[event] = without_ours(hooks.get(event))
    if install:
        hooks['UserPromptSubmit'].append({'hooks': [{'type': 'command', 'command': hook_command('recall', agent), 'timeout': 12}]})
        for event in ('Stop', 'PreCompact'):
            hooks[event].append({'hooks': [{'type': 'command', 'command': hook_command('capture', agent), 'timeout': 10}]})
    for event in [e for e, v in hooks.items() if not v]:
        del hooks[event]
    write_json(path, data)


def installed(path, agent=None):
    data = read_json(path, {}) or {}
    # The whole agent name: "--agent workbuddy-old" is not WorkBuddy's.
    named = re.compile(r'--agent ' + re.escape(agent or '') + r'(?![\w-])')
    return any(is_dazi_hook(hook) and (agent is None or named.search(str(hook.get('command', ''))))
               for groups in (data.get('hooks') or {}).values() for group in groups or [] for hook in group.get('hooks', []))


def set_antigravity(path, install):
    """Antigravity keeps hooks by name in one hooks.json: ours is the entry called dazi, the rest is left alone."""
    data = read_json(path, {}) or {}
    if not isinstance(data, dict):
        raise ValueError(t('hooks.error.notJsonObject', path=path))
    if path.exists() and install:
        backup = path.with_name(path.name + '.before-dazi')
        if not backup.exists():
            backup.write_bytes(path.read_bytes())
    data.pop('dazi', None)
    if install:
        data['dazi'] = {
            'PreInvocation': [{'type': 'command', 'command': hook_command('recall', 'antigravity'), 'timeout': 12}],
            'Stop': [{'type': 'command', 'command': hook_command('capture', 'antigravity'), 'timeout': 7300}],
        }
    if data or path.exists():
        write_json(path, data)


def antigravity_installed(path):
    ours = (read_json(path, {}) or {}).get('dazi') if isinstance(read_json(path, {}), dict) else None
    return any(HOOK_MARK in str(hook.get('command', '')) for hook in (ours or {}).get('PreInvocation', []) if isinstance(hook, dict))

def antigravity_needs_upgrade(path):
    """Ours is there, but its Stop hook is missing or still has the short time limit a waiting seat cannot use."""
    data = read_json(path, {}) or {}
    ours = (data.get('dazi') or {}) if isinstance(data, dict) else {}
    if not ours:
        return False
    stop = [hook for hook in (ours.get('Stop') or []) if isinstance(hook, dict) and HOOK_MARK in str(hook.get('command', ''))]
    return not stop or any(int(hook.get('timeout', 0) or 0) < 7300 for hook in stop)


def dsh_launcher():
    root = Path(os.environ.get('LOCALAPPDATA') or '') / 'Programs' / 'DeepSeek Harness' / 'resources' / 'runtime' / 'cli' / 'bin'
    for path in (root / 'dsh.cmd', Path('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')):
        if path.exists():
            return path
    return None


def dsh_profile_file(profile):
    return Path(os.environ.get('DSH_HOME') or Path.home() / '.dsh') / 'profiles' / profile / 'package.json'


def run_dsh(*args):
    launcher = dsh_launcher()
    command = ['cmd', '/c', str(launcher), *args] if str(launcher).endswith('.cmd') else [str(launcher), *args]
    done = subprocess.run(command, capture_output=True, timeout=240)
    if done.returncode:
        raise RuntimeError(t('hooks.error.dshFailed', output=(done.stdout + done.stderr).decode('utf-8', errors='replace')[-400:]))


def set_dsh(profile, install):
    """DSH has no command hooks, so a small plugin calls the same recall and capture commands."""
    if not dsh_launcher():
        raise ValueError(t('hooks.error.dshMissing'))
    config = dsh_profile_file(profile)
    if not config.exists():
        raise ValueError(t('hooks.error.dshProfile', profile=profile))
    data = read_json(config, {})
    bundles = data.setdefault('dsh', {}).setdefault('profile', {}).setdefault('bundles', [])
    if not install:
        if DSH_PLUGIN in bundles:
            bundles.remove(DSH_PLUGIN)
            write_json(config, data)
        run_dsh('plugin', '--profile', profile, 'remove', DSH_PLUGIN)
        return
    target = home() / 'dsh-plugin'
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(Path(__file__).with_name('dsh-plugin'), target)
    write_json(home() / 'dsh-plugin.json', {'python': sys.executable, 'vault': str(Path(__file__).with_name('dazi.py'))})
    run_dsh('plugin', '--profile', profile, 'add', 'file:' + target.as_posix())
    data = read_json(config, {})
    bundles = data.setdefault('dsh', {}).setdefault('profile', {}).setdefault('bundles', [])
    if DSH_PLUGIN not in bundles:
        bundles.append(DSH_PLUGIN)
        write_json(config, data)


HOOKS_OFF = 'hooks-off'


def ensure_hooks():
    """Hooks are on by default: installs them for the agents found on this machine, unless the user turned them off.
    DeepSeek Harness is left to an explicit install, since it has to be fully closed first."""
    if (home() / HOOKS_OFF).exists():
        return {'installed': [], 'off': True}
    done, blocked = [], []
    for name, path in {'claude': claude_settings(), 'codex': codex_hooks(), 'workbuddy': workbuddy_settings()}.items():
        if path.parent.exists() and not installed(path, name):
            # A sandbox or a locked-down settings file refuses the write: say so, so the person can run it themselves.
            try:
                set_hooks(path, name, True)
                done.append(name)
            except OSError as error:
                log(f'hooks ensure {name}: {error}')
                blocked.append(name)
    agy = antigravity_hooks()
    # Installed already, but from before a seat could wait in the Stop hook: the hook's time limit is raised in place.
    if agy.parent.exists() and (not antigravity_installed(agy) or antigravity_needs_upgrade(agy)):
        try:
            set_antigravity(agy, True)
            done.append('antigravity')
        except OSError as error:
            log(f'hooks ensure antigravity: {error}')
            blocked.append('antigravity')
    if done:
        try:
            Memory(fresh=True)
        except Exception:
            pass  # not signed in yet: the first prompt after login fills the cache
    return {'installed': done, 'off': False, **({'blocked': blocked} if blocked else {})}


def hooks_command(args):
    targets = {'claude': claude_settings(), 'codex': codex_hooks(), 'workbuddy': workbuddy_settings()}
    if args.action == 'notify':
        return notify_command(getattr(args, 'mode', None))
    if getattr(args, 'mode', None):
        raise ValueError(t('hooks.error.modeOnlyNotify'))
    if args.action == 'ensure':
        result = ensure_hooks()
        # Whoever ran ensure (the first-run check) tells the person, so the client does not say it again.
        try:
            desktop = ensure_new_task_pref(told=True)
        except Exception as error:
            log(f'hooks ensure desktop pref: {error}')
            desktop = {'status': 'failed'}
        if 'antigravity' in result.get('installed', []):
            result['next'] = ANTIGRAVITY_RESTART_NOTICE
        return {**result, 'desktop': desktop} if desktop['status'] in ('set', 'blocked', 'failed', 'unreadable') else result
    # Turning hooks off sticks: ensure never brings them back until the user installs again.
    marker = home() / HOOKS_OFF
    if args.action == 'install' and args.client == 'doubao':
        doubao_ready()  # nothing is changed when the Doubao CLI or the Dazi login is missing
    if args.action == 'uninstall' and args.client == 'all':
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text('', encoding='utf-8')
    elif args.action == 'install' and args.client != 'doubao':
        # Turning Doubao on alone leaves the other clients as the person set them.
        marker.unlink(missing_ok=True)
    if args.action == 'status':
        # Installed means installed for that agent: WorkBuddy's old hand-made Claude hooks do not count as WorkBuddy's.
        result = {name: {'installed': installed(path, name), 'config': str(path)} for name, path in targets.items()}
        result['dsh'] = {'installed': DSH_PLUGIN in str(read_json(dsh_profile_file(args.dsh_profile), {})), 'profile': args.dsh_profile}
        result['antigravity'] = {'installed': antigravity_installed(antigravity_hooks()), 'config': str(antigravity_hooks())}
        result['doubao'] = doubao_status()
        result['messageNotice'] = notify_mode()
        return result
    # "all" reaches WorkBuddy only where it is installed: a machine without it gets no ~/.workbuddy made for it.
    chosen = [name for name, path in targets.items() if args.client == name or (args.client == 'all' and (name != 'workbuddy' or path.parent.exists()))]
    for name in chosen:
        set_hooks(targets[name], name, args.action == 'install')
    if args.client == 'antigravity' or (args.client == 'all' and antigravity_hooks().parent.exists()):
        set_antigravity(antigravity_hooks(), args.action == 'install')
        chosen.append('antigravity')
    if args.client == 'dsh' or (args.client == 'all' and dsh_profile_file(args.dsh_profile).exists()):
        set_dsh(args.dsh_profile, args.action == 'install')
        chosen.append('dsh')
    # Doubao only when named: its watcher takes messages for itself. Turning everything off stops it as well.
    autostart = None
    if args.client == 'doubao' or (args.client == 'all' and args.action == 'uninstall' and doubao_config().exists()):
        autostart = set_doubao(args.action == 'install')
        chosen.append('doubao')
    Memory(fresh=True)
    if args.action == 'install' and chosen == ['doubao']:
        return {'installed': chosen, 'autostart': autostart, 'tasksFolder': str(home() / 'doubao'),
                'next': t('hooks.doubao.installedAutostart') if autostart else t('hooks.doubao.installedNoAutostart')}
    return {'installed': chosen, 'next': t('hooks.install.nextAntigravity') if 'antigravity' in chosen else t('hooks.install.next')} if args.action == 'install' else {'removed': chosen}


# ---------- Doubao: no hooks, so a watcher on this computer starts a Doubao task for each message ----------
#
# Neither the Doubao desktop app nor the Doubao CLI lets a person hook a command onto a turn (checked 2026-11-30
# against desktop 2.24.9, CLI 2.38.4 and the help centre). What the CLI does have is a one-shot mode,
# `doubao -p -`, whose conversation then shows in the person's Doubao history on every device. So for someone who
# works in Doubao, a small watcher started at login asks Dazi every little while for what has come in, and starts one
# Doubao task per message: the person is told by a notification, and the task is already on it. Installed only on
# request (`hooks install --client doubao`): the watcher takes messages for itself, which would take them from a person
# who works in Claude or Codex as well.

DOUBAO_LABEL = 'com.example.dazi.doubao-watch'
DOUBAO_POLL_SECONDS = 20
DOUBAO_MAX_RUNNING = 2
DOUBAO_TASK_SECONDS = 60 * 60
DOUBAO_RETRY_SECONDS = 10 * 60
DOUBAO_MAX_TRIES = 3
# What a client sets for its own conversations: a task started from here is Doubao's, whoever started the watcher.
AGENT_ENV_KEYS = ('CLAUDECODE', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONVERSATION_ID', 'CODEX_THREAD_ID',
                  'CODEX_TOOL_CALL_ID', 'CODEBUDDY_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT',
                  'DSH_SESSION_ID', 'DAZI_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT')


def doubao_config():
    return home() / 'doubao-watch.json'


def doubao_binary():
    """The Doubao CLI's own program, run directly: the npm command in front of it is a script (a .cmd on Windows) that
    only finds this same program. Where it is not, whatever `doubao` the PATH gives."""
    if os.environ.get('DAZI_DOUBAO_BIN'):
        return os.environ['DAZI_DOUBAO_BIN']
    if os.name == 'nt':
        native = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData' / 'Local') / 'doubao_cli' / 'app' / 'current' / 'doubao.exe'
    elif sys.platform == 'darwin':
        native = Path.home() / 'Library' / 'Application Support' / 'doubao_cli' / 'app' / 'current' / 'doubao'
    else:
        native = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local' / 'share') / 'doubao_cli' / 'app' / 'current' / 'doubao'
    return str(native) if native.exists() else shutil.which('doubao')


def doubao_command(binary, *args):
    return (['cmd', '/c', binary] if str(binary).lower().endswith(('.cmd', '.bat')) else [binary]) + list(args)


def dazi_identity(memory=None):
    """Who is signed in to Dazi here (their personal space, which a new login does not change), as a fingerprint: the
    watcher hands messages to the Doubao account it was installed with, so it stops when someone else signs in."""
    try:
        info = (memory or Memory()).info
    except Exception:
        return ''
    return hashlib.sha256(f"{info.get('platform')}|{info.get('spaceId')}".encode()).hexdigest()


def private(path, mode):
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def doubao_root():
    """The folder every task, and the record of them, lives in: only the person can open it."""
    root = home() / 'doubao'
    root.mkdir(parents=True, exist_ok=True)
    private(root, 0o700)
    return root


def doubao_workdir(message_id):
    """Each message gets a folder of its own, so two tasks never write over each other's files. Doubao reads the
    AGENTS.md in the folder it works in: a copy of the one next to them, which the person may edit."""
    root = doubao_root()
    folder = root / re.sub(r'[^A-Za-z0-9_.-]', '_', str(message_id))[:80]
    # Only the person: what colleagues send, and what Doubao makes of it, is theirs.
    folder.mkdir(parents=True, exist_ok=True)
    private(folder, 0o700)
    template = root / 'AGENTS.md'
    python, script = Path(sys.executable).as_posix(), Path(__file__).with_name('dazi.py').as_posix()
    try:
        if not template.exists():
            template.write_text(t('hooks.doubao.agent.template', python=python, script=script), encoding='utf-8')
        if not (folder / 'AGENTS.md').exists():
            shutil.copyfile(template, folder / 'AGENTS.md')
    except OSError:
        pass
    return folder


def doubao_brief(m):
    """What the Doubao task is asked to do: the message in one line it can show as its title, then how to handle it.
    A task is reported back on; a message is only read, the way the other clients treat it."""
    script = Path(__file__).with_name('dazi.py')
    run_ = f'"{sys.executable}" "{script}"'
    if m.get('groupId'):
        sender = t('hooks.who.inGroup', group=clip(m.get('groupName'), 20), name=clip(m.get('from'), 20))
    elif m.get('toSelf'):
        sender = t('hooks.doubao.senderOwn', agent=AGENT_NAMES.get(m.get('fromAgent'), t('hooks.who.otherAgent')))
    else:
        sender = clip(m.get('from'), 20) or t('hooks.doubao.senderColleague')
    task = m.get('kind') == 'task' and m.get('noticeKind') != 'mention'
    # The first line is what Doubao names the conversation after, so the list says it is Dazi's and from whom.
    body = clip(plain_text(m.get('body')), 40) or t('hooks.text.attachmentsOnly')
    head = t('hooks.doubao.headTask', sender=sender, body=body) if task else t('hooks.doubao.headMessage', sender=sender, body=body)
    how = t('hooks.doubao.agent.task', run=run_, id=m.get('id')) if task else t('hooks.doubao.agent.message', run=run_)
    group = t('hooks.doubao.agent.group', run=run_, group=m.get('groupId')) if m.get('groupId') else ''
    return head, (f"{head}\n\n{t('hooks.doubao.agent.intro', id=m.get('id'))}\n"
                  + t('hooks.doubao.agent.read', run=run_, id=m.get('id'))
                  + COLLEAGUE_BRIEF + how + group + t('hooks.doubao.agent.end'))


def doubao_wanted(m):
    """A message the watcher starts a task for: one that asks something of the person, not yet in hand anywhere."""
    if not m.get('id') or m.get('info') or m.get('read') or m.get('dismissed'):
        return False
    if m.get('hold') == 'elsewhere':
        return False  # another conversation on one of the person's clients is offering it already
    return not isinstance(m.get('decision'), dict)  # a decision is the person's own choice: told, not handled


def sent_after(m, since):
    """Sent after the watcher was first turned on: what was unread before is not suddenly handed to Doubao in a heap;
    the person still has it in the panel."""
    try:
        from datetime import datetime
        at = datetime.fromisoformat(str(m.get('sentAt') or '').replace('Z', '+00:00')).timestamp()
    except ValueError:
        return True
    return at >= since


def doubao_say(started, others):
    """One notification for the messages Doubao is now handling, one for the rest that came in (a decision, a notice
    the server has marked read already): who sent what. What another client is offering, what was told before, and,
    while the desktop client is open, what it tells by itself, is not said again."""
    path = home() / 'toasted.json'
    told = read_json(path, []) or []
    others = [m for m in others if m.get('hold') != 'elsewhere' and m.get('id') not in told]
    said = [m.get('id') for m in started + others if m.get('id') not in told]
    if said:
        try:
            write_json(path, (told + said)[-300:])
        except OSError:
            pass
    for group, lead in ((started, True), (others if others and not desktop_client_running() else [], False)):
        if not group:
            continue
        first = group[0]
        title = toast_title(first) + (t('hooks.toast.inAll', count=len(group)) if len(group) > 1 else '')
        body = clip(plain_text(first.get('body')), 70) or t('hooks.text.attachmentsOnly')
        system_toast(title, t('hooks.doubao.started', body=body) if lead else body)


def doubao_tell_updates(updates):
    """How what the person sent has ended: claimed by this watcher, so it is told here, once, however many."""
    if not updates:
        return
    first = updates[0]
    event = first.get('event') if first.get('event') in ('read', 'done', 'declined') else 'other'
    more = t('hooks.toast.moreUpdates', count=len(updates)) if len(updates) > 1 else ''
    system_toast(t('hooks.toast.update.' + event, name=clip(first.get('to'), 20)) + (t('hooks.toast.inAll', count=len(updates)) if len(updates) > 1 else ''),
                 t('hooks.toast.youSent', body=clip(first.get('body'), 30) or t('hooks.text.attachmentsOnly'))
                 + (t('hooks.card.updateNote', note=clip(first.get('note'), 50)) if first.get('note') else '') + more)


def stop_tree(process):
    """A task past its hour goes with whatever it started (a conversion, an upload), not only the Doubao process."""
    try:
        if os.name == 'nt':
            subprocess.run(['taskkill', '/T', '/F', '/PID', str(process.pid)], capture_output=True, timeout=30, creationflags=0x08000000)
        else:
            import signal
            os.killpg(process.pid, signal.SIGKILL)
    except (OSError, subprocess.SubprocessError):
        process.kill()


def doubao_key(m):
    """A group message first only naming the person and later handed to them as a task is two jobs, one each."""
    task = m.get('kind') == 'task' and m.get('noticeKind') != 'mention'
    return f"{m['id']}:task" if task and m.get('groupId') else str(m['id'])


class DoubaoWatch:
    """The watcher's state: which messages it has started tasks for, the tasks still running, and the messages it has
    taken but has no room for yet (a batch of three group tasks with two places free: the third waits here, since the
    server will not hand it out again for half an hour)."""

    def __init__(self, binary, launch=None, since=0):
        self.binary, self.since = binary, since
        # Inside the person-only folder, so even the moment it is being written nobody else can read it.
        self.state_path = doubao_root() / 'tasks.json'
        self.tasks = read_json(self.state_path, {}) or {}
        self.running, self.waiting = {}, {}
        self.launch = launch or self._launch

    def _save(self):
        # A month of records is plenty to never start the same message twice.
        cutoff = time.time() - 30 * 86400
        self.tasks = {k: v for k, v in self.tasks.items() if isinstance(v, dict) and v.get('at', 0) > cutoff}
        try:
            write_json(self.state_path, self.tasks)
        except OSError as error:
            log(f'doubao watch state: {error}')

    def _launch(self, m):
        title, brief = doubao_brief(m)
        folder = doubao_workdir(m['id'])
        env = {k: v for k, v in os.environ.items() if k not in AGENT_ENV_KEYS}
        # dazi.py run by this task says it is no particular client's: never a Codex or Claude seat it is not.
        env['DAZI_DOUBAO_TASK'] = str(m.get('id'))
        kwargs = {'stdin': subprocess.PIPE, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL,
                  'cwd': str(folder), 'env': env, 'close_fds': True}
        if os.name == 'nt':
            kwargs['creationflags'] = 0x08000000 | 0x00000200
        else:
            kwargs['start_new_session'] = True
        # The brief goes in on standard input: on the command line anyone on the computer could read it.
        process = subprocess.Popen(doubao_command(self.binary, '-C', str(folder), '-p', '-'), **kwargs)
        try:
            process.stdin.write(brief.encode('utf-8'))
            process.stdin.close()
        except OSError:
            stop_tree(process)
            raise
        return process

    def _failed(self, key, m, error, started=True):
        """A task that could not start or did not end well. Tried again later only while the message is still unread
        (Doubao never got to it); the person is told at once either way, so nothing waits on them unseen."""
        now = time.time()
        record = self.tasks.get(key) or {}
        tries = record.get('tries', 0) + (0 if record.get('status') == 'running' else 1)
        self.tasks[key] = {**record, 'status': 'failed', 'tries': tries, 'failedAt': now, 'at': now}
        log(f'doubao watch task {key}: {error}')
        again = not started and tries < DOUBAO_MAX_TRIES
        what = clip(plain_text((m or {}).get('body') or record.get('title')), 40) or t('hooks.doubao.aMessage')
        if not record.get('toldFailure'):
            system_toast(t('hooks.doubao.failedTitle'), t('hooks.doubao.failedRetry', what=what) if again else t('hooks.doubao.failed', what=what))
            self.tasks[key]['toldFailure'] = True

    def orphans(self):
        """Tasks a watcher before this one started and that are still running: they hold their places."""
        return sum(1 for key, r in self.tasks.items() if r.get('status') == 'running' and key not in self.running and process_alive(r.get('pid')))

    def offer(self, messages):
        """Starts a task for each new message, two at a time; the rest wait for a free place. Returns the messages it
        started tasks for."""
        started, now, changed = [], time.time(), False
        offered = {doubao_key(m) for m in messages if m.get('id')}
        # A direct message waiting for a place comes back in every look while it is unread; one that no longer does
        # was read, dismissed or taken back by its sender, and is not handed to Doubao. A group one is handed out once.
        self.waiting = {k: m for k, m in self.waiting.items() if m.get('groupId') or k in offered}
        for m in messages:
            if doubao_wanted(m) and sent_after(m, self.since):
                self.waiting[doubao_key(m)] = m
        for key, m in list(self.waiting.items()):
            record = self.tasks.get(key) or {}
            if key in self.running or record.get('status') in ('running', 'done'):
                self.waiting.pop(key, None)
                continue
            if record.get('tries', 0) >= DOUBAO_MAX_TRIES:
                self.waiting.pop(key, None)
                continue
            if now - record.get('failedAt', 0) < DOUBAO_RETRY_SECONDS:
                continue
            if len(self.running) + self.orphans() >= DOUBAO_MAX_RUNNING:
                break
            self.waiting.pop(key, None)
            try:
                process = self.launch(m)
            except (OSError, ValueError) as error:
                self._failed(key, m, f'没启动：{type(error).__name__}', started=False)
                changed = True
                continue
            self.running[key] = (process, now, m)
            self.tasks[key] = {**record, 'status': 'running', 'tries': record.get('tries', 0) + 1, 'at': now, 'pid': process.pid,
                               'title': clip(plain_text(m.get('body')), 40)}
            started.append(m)
            changed = True
        if changed:
            self._save()
        return started

    def reap(self):
        """Tasks that ended: done, or failed. One that runs past the hour is stopped."""
        changed, now = False, time.time()
        for key, (process, since, m) in list(self.running.items()):
            code = process.poll()
            if code is None and now - since > DOUBAO_TASK_SECONDS:
                stop_tree(process)
                code = process.wait()
            if code is None:
                continue
            del self.running[key]
            if code == 0:
                self.tasks[key] = {**(self.tasks.get(key) or {}), 'status': 'done', 'at': now}
            else:
                # Only the exit code: what Doubao wrote may quote the message, and this log goes out with a report.
                self._failed(key, m, f'退出码 {code}')
            changed = True
        # A task left as running by a watcher that stopped is not running any more: it may be tried again.
        for key, record in self.tasks.items():
            if record.get('status') == 'running' and key not in self.running and not process_alive(record.get('pid')):
                record.update(status='failed', failedAt=0)
                changed = True
        if changed:
            self._save()


def doubao_poll(memory, session):
    """What has come in since the last look, held for this watcher so no other conversation offers it as well."""
    data = memory.client.call('memories/recall', 'POST', {'query': '', 'sessionId': session, 'agent': 'doubao',
                                                         'messages': True, 'holds': True, 'shares': False}, timeout=30)
    waiting = (data.get('messagesWaiting') or {}).get('messages') or []
    return data.get('messages') or [], waiting, data.get('messageUpdates') or [], data.get('skillVersion')


def doubao_watch(once=False):
    """Runs until the watcher is uninstalled. One copy per computer; a newer Skill restarts it in place."""
    config = read_json(doubao_config(), None)
    if not config:
        return {'running': False, 'reason': t('hooks.doubao.notInstalled')}
    pid_file = home() / 'doubao-watch.pid'
    other = read_json(pid_file, {}) or {}
    if other.get('pid') and other.get('pid') != os.getpid() and process_alive(other.get('pid')):
        return {'running': True, 'pid': other['pid']}
    write_json(pid_file, {'pid': os.getpid(), 'at': time.time()})
    script = Path(__file__).resolve()
    stamp = script.stat().st_mtime
    watch = DoubaoWatch(None, since=float(config.get('at') or 0))
    dazi.REQUEST_AGENT[0] = ''
    failures, warned = 0, set()
    def warn(key, title, body, *, local_alert=False):
        if key not in warned and system_toast(title, body, local_alert=local_alert):
            warned.add(key)
    # Every request says it comes from Doubao's watcher, never from the client whose folder the Skill sits in.
    os.environ['DAZI_DOUBAO_TASK'] = 'watch'
    while True:
        # Read every round: a reinstall (another account, a moved Doubao CLI) takes effect without a restart.
        config = read_json(doubao_config(), None)
        if not config:
            break
        try:
            watch.reap()
            who = dazi_identity()
            if not who:
                raise RuntimeError('搭子暂时连不上或没登录')  # counted as a failed look: tried again, slower
            if config.get('user') and who != config['user']:
                # Someone else signed in to Dazi here: their messages are not for the Doubao account set up before.
                warn('identity', t('hooks.doubao.pausedTitle'), t('hooks.doubao.pausedBody'), local_alert=True)
            elif not (doubao_binary() or config.get('doubao')):
                warn('binary', t('hooks.doubao.missingTitle'), t('hooks.doubao.missingBody'))
            elif notify_mode() != 'quiet':
                # quiet: the person asked for messages to stay quiet; no notification and no task, the panel has them.
                watch.binary, watch.since = doubao_binary() or config.get('doubao'), float(config.get('at') or 0)
                arrived, waiting, updates, latest = doubao_poll(Memory(), str(config.get('session') or 'doubao-watch'))
                failures = 0
                maybe_update(latest)
                started = watch.offer(arrived + waiting)
                others = [m for m in arrived if m.get('id') and m not in started and not (doubao_wanted(m) and sent_after(m, watch.since))]
                doubao_say(started, others)
                doubao_tell_updates(updates)
        except Exception as error:
            failures += 1
            log(f'doubao watch: {type(error).__name__}: {str(error)[:120]}')
        if once:
            break
        time.sleep(min(300, DOUBAO_POLL_SECONDS * (1 + min(failures, 10))))
        try:
            if script.stat().st_mtime != stamp and not watch.running:
                # The Skill updated itself: carry on as the new version.
                pid_file.unlink(missing_ok=True)
                os.execv(sys.executable, [sys.executable, '-B', str(script.with_name('dazi.py')), 'doubao-watch'])
        except OSError:
            pass
    if (read_json(pid_file, {}) or {}).get('pid') == os.getpid():
        pid_file.unlink(missing_ok=True)
    return {'running': False}


def pythonw():
    """On Windows, the Python that opens no console window, for something that runs in the background."""
    candidate = Path(sys.executable).with_name('pythonw.exe')
    return str(candidate) if os.name == 'nt' and candidate.exists() else sys.executable


def launch_agent_plist():
    return Path.home() / 'Library' / 'LaunchAgents' / (DOUBAO_LABEL + '.plist')


def windows_startup_file():
    return Path(os.environ.get('APPDATA') or Path.home() / 'AppData' / 'Roaming') / 'Microsoft' / 'Windows' / 'Start Menu' / 'Programs' / 'Startup' / 'dazi-doubao-watch.vbs'


def start_doubao_watch():
    """Starts the watcher now, on its own, outside whatever conversation installed it."""
    command = [pythonw(), '-B', str(Path(__file__).with_name('dazi.py')), 'doubao-watch']
    env = {k: v for k, v in os.environ.items() if k not in AGENT_ENV_KEYS}
    kwargs = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL, 'close_fds': True, 'env': env}
    if os.name == 'nt':
        kwargs['creationflags'] = 0x00000008 | 0x00000200 | 0x08000000
    else:
        kwargs['start_new_session'] = True
    subprocess.Popen(command, **kwargs)


def doubao_ready():
    """What has to be true before anything is written: the Doubao CLI is here and someone is signed in to Dazi."""
    binary = doubao_binary()
    if not binary:
        raise ValueError(t('hooks.doubao.noCli'))
    if not (dazi.load_credentials() or {}).get('token'):
        # A token only in this terminal's environment never reaches a job started at login.
        raise ValueError(t('hooks.doubao.noLogin'))
    if not dazi_identity():
        raise ValueError(t('hooks.doubao.noSpace'))
    return binary


def set_doubao(install):
    """At login the watcher starts by itself: a launch agent on macOS, a line in the Startup folder on Windows.
    Returns where that is set up, or None where nothing starts it at login (Linux: started now only)."""
    script = Path(__file__).with_name('dazi.py')
    if install:
        binary = doubao_ready()
        before = read_json(doubao_config(), {}) or {}
        same = before.get('user') == dazi_identity()
        # A reinstall keeps when the watcher was first turned on and its own name with the server.
        write_json(doubao_config(), {'doubao': binary, 'python': sys.executable, 'script': str(script), 'user': dazi_identity(),
                                     'at': before.get('at') if same and before.get('at') else time.time(),
                                     'session': before.get('session') if same and before.get('session') else 'doubao-watch-' + os.urandom(4).hex()})
    else:
        doubao_config().unlink(missing_ok=True)
    dazi_home = os.environ.get('DAZI_HOME')
    autostart = None
    if sys.platform == 'darwin':
        plist, domain = launch_agent_plist(), f'gui/{os.getuid()}'
        subprocess.run(['launchctl', 'bootout', domain, str(plist)], capture_output=True, timeout=30)
        if install:
            plist.parent.mkdir(parents=True, exist_ok=True)
            import plistlib
            job = {'Label': DOUBAO_LABEL, 'ProgramArguments': [sys.executable, '-B', str(script), 'doubao-watch'],
                   'RunAtLoad': True, 'KeepAlive': {'SuccessfulExit': False}, 'ProcessType': 'Background',
                   'StandardOutPath': os.devnull, 'StandardErrorPath': os.devnull}
            if dazi_home:
                job['EnvironmentVariables'] = {'DAZI_HOME': dazi_home}
            plist.write_bytes(plistlib.dumps(job))
            done = subprocess.run(['launchctl', 'bootstrap', domain, str(plist)], capture_output=True, timeout=30)
            if done.returncode:
                start_doubao_watch()
            autostart = str(plist)
        else:
            plist.unlink(missing_ok=True)
    elif os.name == 'nt':
        startup = windows_startup_file()
        if install:
            startup.parent.mkdir(parents=True, exist_ok=True)
            quote = lambda value: '""' + str(value).replace('"', '') + '""'
            lines = ['Set shell = CreateObject("WScript.Shell")']
            if dazi_home:
                lines.append(f'shell.Environment("PROCESS")("DAZI_HOME") = "{dazi_home.replace(chr(34), "")}"')
            lines.append(f'shell.Run "{quote(pythonw())} -B {quote(script)} doubao-watch", 0, False')
            startup.write_text('\r\n'.join(lines) + '\r\n', encoding='utf-16')
            start_doubao_watch()
            autostart = str(startup)
        else:
            startup.unlink(missing_ok=True)
    elif install:
        start_doubao_watch()
    # Uninstalled: without its configuration the watcher stops by itself at its next look (within half a minute).
    return autostart


def doubao_status():
    config = read_json(doubao_config(), None)
    pid = (read_json(home() / 'doubao-watch.pid', {}) or {}).get('pid')
    return {'installed': bool(config), 'running': bool(pid and process_alive(pid)), 'doubaoCli': doubao_binary(),
            'tasksFolder': str(home() / 'doubao'),
            **({'paused': t('hooks.doubao.paused')} if config and config.get('user') and config['user'] != dazi_identity() else {})}


# ---------- history and memory commands ----------

def recent_files(root, pattern, limit):
    files = [p for p in Path(root).rglob(pattern)] if Path(root).exists() else []
    return sorted(files, key=lambda p: p.stat().st_mtime, reverse=True)[:limit]


def dsh_history(limit):
    script = Path(__file__).with_name('dsh_history.mjs')
    if not script.exists():
        return []
    done = subprocess.run(['node', str(script), '--sessions', str(limit)], capture_output=True, timeout=180)
    return [item['text'] for item in (json.loads(line) for line in done.stdout.decode('utf-8', errors='replace').splitlines() if line.strip()) if item.get('text')]


def user_lines(agent, limit):
    if agent == 'dsh':
        return dsh_history(limit)
    if agent == 'antigravity':
        files = recent_files(Path.home() / '.gemini' / 'antigravity' / 'brain', 'transcript.jsonl', limit)
    elif agent == 'claude':
        files = recent_files(Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude') / 'projects', '*.jsonl', limit)
    elif agent == 'workbuddy':
        files = recent_files(Path(os.environ.get('WORKBUDDY_CONFIG_DIR') or Path.home() / '.workbuddy') / 'projects', '*.jsonl', limit)
    else:
        files = recent_files(Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions', '*.jsonl', limit)
    lines = []
    for path in files:
        lines += [item['text'] for item in read_turns(agent, path) if item['role'] == 'user']
    return lines


SKIP_DIRS = {'.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', '.idea', '.vscode', 'target', '.cache', 'vendor'}
FILE_TYPES = {'.pdf', '.docx', '.pptx', '.xlsx', '.csv', '.txt', '.md', '.json', '.html', '.htm', '.mp3', '.wav', '.m4a', '.mp4', '.mov', '.png', '.jpg', '.jpeg'}
# Names that say "do not share this without a person deciding": money, contracts, pay, anything that opens a door.
SENSITIVE_NAME = dazi.SENSITIVE_NAME


def scan_sessions(days, limit):
    """What this machine's agents worked on lately, by folder: enough to tell which projects there are and which
    conversations belong to each. Nothing is read aloud here but the opening line; the agent reads on from the path."""
    since = time.time() - days * 86400
    roots = {'claude': Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude') / 'projects', 'codex': Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions',
             'antigravity': Path.home() / '.gemini' / 'antigravity' / 'brain',
             'workbuddy': Path(os.environ.get('WORKBUDDY_CONFIG_DIR') or Path.home() / '.workbuddy') / 'projects'}
    groups = {}
    for agent, root in roots.items():
        for path in recent_files(root, 'transcript.jsonl' if agent == 'antigravity' else '*.jsonl', 400):
            modified = path.stat().st_mtime
            if modified < since:
                continue
            cwd = ''
            try:
                with open(path, encoding='utf-8', errors='replace') as lines:
                    for _ in range(40):
                        line = lines.readline()
                        if not line:
                            break
                        found = re.search(r'"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"', line)
                        if found:
                            cwd = json.loads('"' + found.group(1) + '"')
                            break
            except (OSError, ValueError):
                pass
            turns = [item for item in read_turns(agent, path) if item['role'] == 'user']
            if not turns:
                continue
            group = groups.setdefault(cwd or '', {'folder': cwd or '', 'sessions': [], 'lastActive': 0})
            group['lastActive'] = max(group['lastActive'], modified)
            group['sessions'].append({'agent': agent, 'path': str(path), 'modified': time.strftime('%Y-%m-%d %H:%M', time.localtime(modified)), 'userTurns': len(turns), 'opening': clip(turns[0]['text'], 120)})
    out = sorted(groups.values(), key=lambda g: g['lastActive'], reverse=True)
    for group in out:
        group['lastActive'] = time.strftime('%Y-%m-%d', time.localtime(group['lastActive']))
        group['count'] = len(group['sessions'])
        group['sessions'] = sorted(group['sessions'], key=lambda s: s['modified'], reverse=True)[:limit]
    return {'days': days, 'folders': out, 'note': t('hooks.scan.agent.sessionsNote')}


def scan_files(root, days, limit):
    """The documents under a folder the person pointed at: names, sizes and dates, never contents. Code repositories
    are named and passed over, and anything whose name speaks of money, contracts or credentials is marked."""
    base = Path(root).expanduser()
    if not base.is_dir():
        raise ValueError(t('hooks.error.noFolder', folder=root))
    since = time.time() - days * 86400 if days else 0
    files, repos, other = [], [], 0
    for folder, names, entries in os.walk(base):
        here = Path(folder)
        if '.git' in names and here != base:
            repos.append(str(here)); names[:] = []
            continue
        names[:] = [n for n in names if n not in SKIP_DIRS and not n.startswith('.')]
        for name in entries:
            path = here / name
            if path.suffix.lower() not in FILE_TYPES or name.startswith(('.', '~$')):
                other += 1
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            if stat.st_mtime < since:
                continue
            flags = ([t('hooks.scan.flagSensitive')] if SENSITIVE_NAME.search(name) else []) + ([t('hooks.scan.flagLarge')] if stat.st_size > 100 * 1024 * 1024 else [])
            files.append({'path': str(path), 'folder': str(here.relative_to(base)) if here != base else '', 'name': name, 'sizeKB': max(1, stat.st_size // 1024), 'modified': time.strftime('%Y-%m-%d', time.localtime(stat.st_mtime)), **({'flags': flags} if flags else {})})
    files.sort(key=lambda f: f['modified'], reverse=True)
    return {'root': str(base), 'files': files[:limit], 'total': len(files), 'truncated': len(files) > limit, 'codeRepositories': repos, 'otherFilesIgnored': other,
            'note': t('hooks.scan.agent.filesNote')}


def history_import(args):
    memory = Memory(fresh=True)
    report = {}
    for agent in (list(AGENTS) if args.agent == 'all' else [args.agent]):
        seen, kept, size = set(), [], 0
        for line in user_lines(agent, args.sessions):
            line = line.strip()[:1000]
            if len(line) < 8 or line in seen:
                continue
            seen.add(line)
            if size + len(line) > MAX_HISTORY_CHARS:
                break
            kept.append('用户：' + line)
            size += len(line)
        if args.dry_run:
            report[agent] = {'sessions': args.sessions, 'messages': len(kept), 'chars': size}
            continue
        if not kept:
            report[agent] = {'messages': 0, 'saved': []}
            continue
        result = memory.capture(agent, 'history', '\n'.join(kept), mode='history')
        report[agent] = {'messages': len(kept), 'saved': [item['title'] for item in result.get('saved') or []]}
    return report


def find_memory(memory, memory_id):
    """One of the caller's own memories by id, however old. The list only carries the latest page, so a backlog older than
    that could not be accepted. A server from
    before memories/<id> answers with an error; then the pending list and the default one are paged through instead."""
    try:
        found = memory.client.call('memories/' + quote(str(memory_id), safe=''))
        if isinstance(found, dict) and isinstance(found.get('memory'), dict) and found['memory'].get('id') == memory_id:
            return found['memory']
    except (RuntimeError, ValueError):
        pass
    for status in ('pending', None):
        for item in list_memories(memory, status, everything=True, counted=False)['memories']:
            if item.get('id') == memory_id:
                return item
    return None


def list_memories(memory, status=None, offset=0, limit=200, everything=False, counted=True):
    """The caller's memories newest first. everything=True follows the pages to the end; total is the whole count."""
    rows, start = [], max(int(offset or 0), 0)
    skip = start
    while True:
        query = {**({'status': status} if status else {}), **({'offset': str(skip)} if skip else {}), 'limit': str(limit)}
        page = memory.client.call('memories', query=query) or {}
        got = page.get('memories') or []
        total = page.get('total')
        if total is None:
            # A server from before paging ignores offset and sends only its latest page; the count comes from stats instead.
            if start:
                raise ValueError(t('hooks.memory.upgrade'))
            counts = ((memory.client.call('memories/stats') or {}).get('statuses') or {}) if counted else {}
            total = sum(int(counts.get(s) or 0) for s in ([status] if status else ['active', 'pending', 'published']))
            rows = got
            return {'memories': rows, 'total': max(total, len(rows)), 'offset': 0, 'shown': len(rows),
                    **({'note': t('hooks.memory.limited', count=len(rows))} if total > len(rows) else {})}
        rows += got
        if not everything or not got or skip + len(got) >= total:
            return {'memories': rows, 'total': total, 'offset': start, 'shown': len(rows)}
        skip += len(got)


def accept(memory, memory_id, project):
    item = find_memory(memory, memory_id)
    # Only what the list used to offer: one already settled is not filed a second time.
    if not item or item.get('status') not in ('pending', 'active', 'published'):
        raise ValueError(t('hooks.memory.settled', status=item['status']) if item else t('hooks.error.noSuggestion'))
    name = project or item.get('project')
    target = next((p for p in memory.projects if name and p['name'] == name), None)
    if not target:
        raise ValueError(t('hooks.error.chooseProject', projects=t('hooks.list.comma').join(memory.writable())))
    kind_type = {'偏好': '规范', '边界': '规范', '经验': '案例', '卡点': '案例', '决策': '决策', '产物': '案例', '进展': '实体'}[item['kind']]
    day = time.strftime('%Y-%m-%d')
    saved = memory.context(target['id']).call('import', 'POST', {
        'title': item['title'], 'content': f"# {item['title']}\n\n{item['body']}\n", 'type': kind_type, 'kind': item['kind'],
        'author': memory.info.get('user') or t('hooks.memory.authorSelf'), 'tags': [f'日期={day}'], 'requestId': 'mem-' + memory_id, 'confirmConflicts': True,
        **({'directory': item['directory']} if item.get('directory') else {}),
    }, timeout=900)
    memory.client.call('memories/' + memory_id, 'POST', {'action': 'accept'})
    return {'project': target['name'], 'title': item['title'], 'uri': saved.get('uri')}


def show(memory, needle):
    """Opens rules by id or by a word from the title; the hook only lists titles for rules this task did not match."""
    wanted = needle.lower()
    exact = find_memory(memory, needle) if re.fullmatch(r'[0-9a-fA-F-]{36}', needle) else None
    rows = [exact] if exact else list_memories(memory, 'active', everything=True, counted=False)['memories']
    return {'memories': [{k: m.get(k) for k in ('id', 'kind', 'title', 'body', 'tier', 'triggers')} for m in rows
                         if m.get('status') == 'active' and (m['id'].startswith(wanted) or wanted in m['title'].lower())]}


def memory_command(args):
    memory = Memory()
    if args.action == 'add':
        if args.id or not (args.kind and args.title and args.body):
            raise ValueError(t('hooks.memory.addFields'))
        body = {key: getattr(args, key) for key in ('kind', 'title', 'body', 'tier', 'triggers') if getattr(args, key) is not None}
        if args.force:
            body['force'] = True
        return memory.client.call('memories', 'POST', body)
    if not args.id:
        raise ValueError(t('hooks.memory.idRequired'))
    if args.action == 'show':
        return show(memory, args.id)
    if args.action == 'accept':
        item = find_memory(memory, args.id)
        if item and item.get('form') == 'excerpt':
            return memory.client.call('memories/' + args.id, 'POST', {'action': 'accept', **({'project': args.project} if args.project else {})}, timeout=900)
        return accept(memory, args.id, args.project)
    body = {'action': args.action}
    if args.action == 'update':
        fields = (('title', args.title), ('body', args.body), ('tier', args.tier), ('triggers', args.triggers))
        body.update({k: v for k, v in fields if v is not None})
    return memory.client.call('memories/' + args.id, 'POST', body)


def main(argv):
    dazi.utf8_streams()
    parser = argparse.ArgumentParser(prog='dazi.py')
    sub = parser.add_subparsers(dest='command', required=True)
    hook = sub.add_parser('hook')
    hook.add_argument('action', choices=['recall', 'capture', 'capture-worker', 'update-worker'])
    hook.add_argument('--agent', default='claude')
    hook.add_argument('--job')
    hooks = sub.add_parser('hooks')
    hooks.add_argument('action', choices=['install', 'uninstall', 'status', 'ensure', 'notify'])
    hooks.add_argument('mode', nargs='?', choices=NOTIFY_MODES, help=t('hooks.help.notifyMode'))
    hooks.add_argument('--client', choices=['claude', 'codex', 'dsh', 'antigravity', 'workbuddy', 'doubao', 'all'], default='all')
    hooks.add_argument('--dsh-profile', default='desktop')
    history = sub.add_parser('history-import')
    history.add_argument('--agent', choices=['claude', 'codex', 'dsh', 'antigravity', 'workbuddy', 'all'], default='all')
    history.add_argument('--sessions', type=int, default=20)
    history.add_argument('--dry-run', action='store_true')
    capture = sub.add_parser('capture')
    capture.add_argument('text', help=t('hooks.help.captureText'))
    capture.add_argument('--agent', default='agent')
    capture.add_argument('--session', default='manual')
    listing = sub.add_parser('memories', help=t('hooks.memory.list'))
    listing.add_argument('--status', choices=['pending', 'active', 'published', 'accepted', 'dismissed', 'forgotten', 'kept', 'muted'], help=t('hooks.memory.status'))
    listing.add_argument('--offset', type=int, default=0, help=t('hooks.memory.offset'))
    listing.add_argument('--limit', type=int, default=200, help=t('hooks.memory.limit'))
    listing.add_argument('--all', action='store_true', help=t('hooks.memory.all'))
    listing.add_argument('--count', action='store_true', help=t('hooks.memory.count'))
    scan = sub.add_parser('scan-sessions')
    scan.add_argument('--days', type=int, default=60)
    scan.add_argument('--per-folder', type=int, default=5)
    files = sub.add_parser('scan-files')
    files.add_argument('folder')
    files.add_argument('--days', type=int, default=0)
    files.add_argument('--max', type=int, default=500)
    update = sub.add_parser('update')
    update.add_argument('--off', action='store_true')
    update.add_argument('--on', action='store_true')
    update.add_argument('--force', action='store_true')
    desktop = sub.add_parser('desktop-pref', help=t('hooks.help.desktopPref'))
    desktop.add_argument('--off', action='store_true')
    desktop.add_argument('--on', action='store_true')
    sub.add_parser('shares')
    sub.add_parser('memory-stats')
    watch = sub.add_parser('doubao-watch', help=argparse.SUPPRESS)
    watch.add_argument('--once', action='store_true')
    item = sub.add_parser('memory')
    item.add_argument('action', choices=['show', 'forget', 'restore', 'personal', 'update', 'accept', 'dismiss', 'add'])
    item.add_argument('id', nargs='?')
    item.add_argument('--kind', choices=['偏好', '边界', '经验'])
    item.add_argument('--force', action='store_true', help=t('hooks.memory.force'))
    item.add_argument('--project')
    item.add_argument('--title')
    item.add_argument('--body')
    item.add_argument('--tier', choices=['always', 'scene'])
    item.add_argument('--triggers', help=t('hooks.help.triggers'))
    args = parser.parse_args(argv)
    if args.command == 'hook':
        # A hook knows which client runs it; every request it makes says so.
        dazi.REQUEST_AGENT[0] = args.agent if args.agent in AGENTS else ''
        if args.action == 'recall':
            return hook_recall(args.agent)
        if args.action == 'update-worker':
            if is_project_package():
                return 0
            try:
                log(f'update: {json.dumps(update_skill(), ensure_ascii=False)}')
            except Exception as error:
                log(f'update: {error}')
            return 0
        return hook_capture(args.agent) if args.action == 'capture' else capture_worker(args.agent, args.job)
    if args.command == 'hooks':
        result = hooks_command(args)
    elif args.command == 'history-import':
        result = history_import(args)
    elif args.command == 'capture':
        text = sys.stdin.read() if args.text == '-' else args.text
        result = Memory().capture(args.agent, args.session, text)
    elif args.command == 'update':
        marker = home() / UPDATE_OFF
        if args.off:
            marker.parent.mkdir(parents=True, exist_ok=True); marker.write_text('off', encoding='utf-8')
            result = {'autoUpdate': False}
        elif args.on:
            marker.unlink(missing_ok=True)
            result = {'autoUpdate': True}
        else:
            result = {**update_skill(force=args.force), 'autoUpdate': not marker.exists()}
    elif args.command == 'desktop-pref':
        result = desktop_pref_command(args)
    elif args.command == 'scan-sessions':
        result = scan_sessions(args.days, args.per_folder)
    elif args.command == 'scan-files':
        result = scan_files(args.folder, args.days, args.max)
    elif args.command == 'memories':
        result = list_memories(Memory(), args.status, args.offset, 1 if args.count else args.limit, everything=args.all and not args.count)
        if args.count:
            result = {'status': args.status or 'active、pending、published', 'total': result['total']}
    elif args.command == 'shares':
        # What was shared with a person is theirs whichever project they are working in.
        result = Memory().client.call('shares')
    elif args.command == 'memory-stats':
        result = Memory().client.call('memories/stats')
    elif args.command == 'doubao-watch':
        result = doubao_watch(once=args.once)
    else:
        result = memory_command(args)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0
