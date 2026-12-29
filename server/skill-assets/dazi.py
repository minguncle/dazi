#!/usr/bin/env python3
"""dazi.py：搭子项目上下文命令行（只用标准库）。

登录（搭子账号，一次即可）：
  dazi.py login                     # 打开链接、确认验证码，令牌存到 ~/.dazi/credentials.json
  dazi.py projects / dazi.py use 示例咖啡 / dazi.py whoami / dazi.py logout

项目负责人管成员（管理员还能新建项目）：
  dazi.py members / dazi.py add 张三 --role 只读 / dazi.py role 张三 成员 / dazi.py remove 张三
  dazi.py invite --role 成员 --days 7 / dazi.py revoke-invite <ID> / dazi.py find-user 张
  dazi.py new-project 示例咖啡双十一 --client 示例咖啡 --owner 李四

项目上下级：一个项目可以归到一个上级项目下（只有两层）。下级里能读的人可以只读上级，搜索自动带上级；上级搜不到下级：
  dazi.py project-parent                              # 当前项目的归属；dazi.py projects 按层级列出
  dazi.py project-parent 北山酒店信息流 --to 北山酒店   # 下级负责人发起：同时是上级负责人（或管理员）直接生效，否则等上级负责人同意
  dazi.py project-parent 北山酒店信息流 --clear        # 解除：下级负责人、上级负责人、管理员都可以
  dazi.py project-parent-requests / project-parent-approve <申请> / project-parent-reject <申请> --reason 原因 / project-parent-cancel <申请>
  dazi.py search "入住政策" --no-parent               # 只搜本项目，不带上级

分享（晋升）：把本项目的一条内容分享给同事、部门或公司；给同事和部门立即生效，给公司要管理员确认，对方只读可见：
  dazi.py share <uri> --to 部门 [--department AI解决方案部门] --note "为什么值得分享"
  dazi.py promotions / dazi.py approve <ID> / dazi.py reject <ID> --note 原因   # 负责人、部门负责人处理申请

凭证顺序：环境变量 DAZI_TOKEN → ~/.dazi/credentials.json（个人令牌）→ Skill 包里的 config.json（项目凭证，过渡期保留）。
项目：--project 名称或 ID → 环境变量 DAZI_PROJECT → dazi.py use 设的默认项目 → 包里的项目 → 只有一个项目时自动选。

  dazi.py search "冻干咖啡早餐场景的审稿口径" --tag type=规范 --tag 产品=条装
  dazi.py browse [uri]
  dazi.py read <uri> [--offset N --limit N]
  dazi.py taxonomy
  dazi.py resolve "DemoCoffee 标准版 早餐"
  dazi.py import record.md --title "客户要求" --type 决策 --author "来源人"
  dazi.py tools [插件]
  dazi.py call <插件>.<工具> --arg key=value

范围：本项目目录 + 公司通用（范围=公司）；本项目归在上级项目下时再加上级项目（结果标“来自上级项目”）。默认排除"已过期""已迁移"。
"""
import argparse
import base64
from datetime import datetime, timedelta, timezone
import hashlib
import http.client
import json
import os
import platform as platform_module
from pathlib import Path, PureWindowsPath
import re
import secrets
import signal
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

# Chinese and English (docs/i18n.md): t() speaks this run's language, tl() a given one; the words are in locales/.
# dazi_i18n sits next to this file, which is also loaded by its path alone (importlib), its folder not on sys.path.
if os.path.dirname(os.path.abspath(__file__)) not in sys.path:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dazi_i18n
from dazi_i18n import t, tl


def sentences(*parts):
    """Whole sentences one after another, the empty ones left out: run together in Chinese, a space between in English."""
    return (' ' if dazi_i18n.locale() == 'en' else '').join(part for part in parts if part)


def word_list(items):
    """Names said one after another the way this run's language does it: 、 in Chinese, a comma in English."""
    return t('cli.core.listSeparator').join(str(item) for item in items)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


GROUP_DISSOLVE_UPGRADE = t('cli.core.upgrade.dissolve')
GROUP_TRANSFER_UPGRADE = t('cli.core.upgrade.transfer')
GROUP_PIN_UPGRADE = t('cli.core.upgrade.pin')


class ContextConflictError(RuntimeError):
    """The user must review existing records before confirming an import."""
    def __init__(self, message, payload=None):
        super().__init__(message)
        self.payload = payload


class DaziHTTPError(RuntimeError):
    """Dazi answered, with an error status: the message is cli.client.requestFailed in this run's language (Dazi
    request failed (HTTP n): …, 搭子请求失败（HTTP n）：…), with the status
    kept, so a caller can tell an answer from no answer at all, and one answer from another. When the answer was JSON,
    its own code and error text are kept too (code, reason): a caller goes by those, not by reading the message."""
    def __init__(self, message, status, code=None, reason=None, payload=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.reason = reason
        self.payload = payload if isinstance(payload, dict) else None


PROJECT_ID = re.compile(r'(?:general|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})')
LAST_CLI_ERROR = None
RETRY_DELAYS = (1, 2, 4, 8, 15)


class MultipartStream:
    def __init__(self, head, source, tail, chunk_size=1024 * 1024):
        self.parts = [memoryview(head), source, memoryview(tail)]
        self.index = 0
        self.offset = 0
        self.chunk_size = chunk_size

    def read(self, size=-1):
        if size is None or size < 0:
            size = self.chunk_size
        out = bytearray()
        while len(out) < size and self.index < len(self.parts):
            part = self.parts[self.index]
            if hasattr(part, 'read'):
                data = part.read(size - len(out))
                if not data:
                    part.close()
                    self.index += 1
                    continue
            else:
                remaining = len(part) - self.offset
                if remaining <= 0:
                    self.index += 1
                    self.offset = 0
                    continue
                take = min(size - len(out), remaining)
                data = part[self.offset:self.offset + take].tobytes()
                self.offset += take
            out.extend(data)
        return bytes(out)

    def close(self):
        for part in self.parts:
            if hasattr(part, 'close'):
                part.close()


def credentials_path():
    return Path(os.environ.get('DAZI_HOME') or (Path.home() / '.dazi')) / 'credentials.json'


def home():
    return credentials_path().parent


def agent_vault():
    """This file as the agent ran it, made absolute: what the commands handed to the agent name it by. Not resolved:
    where a folder on the way is a link (on some computers <user>/.claude/skills is a junction to <user>/.codex/skills),
    the resolved path is another spelling, which the desktop client's allow rules for a duty session do not let through
    (they name the command line by the path the client found it at; measured 12-01 on real Claude)."""
    return Path(os.path.abspath(__file__))


def _redact_diagnostic(value, key=''):
    if isinstance(value, str):
        if key.lower() == 'sh-authorization':
            return '[已隐藏]'
        return re.sub(r'(?:SH-Authorization\s*[:=]\s*)[^\s,;]+|\b(?:zyt_|zps_|zys_)[A-Za-z0-9_-]{8,}\b|\bBearer\s+[^\s"\'`&,}]+|#t=[^\s"\'`&,}]+', '[已隐藏]', value, flags=re.I)
    if isinstance(value, list):
        return [_redact_diagnostic(item) for item in value]
    if isinstance(value, dict):
        return {key: _redact_diagnostic(item, key) for key, item in value.items()}
    return value


def _tail_log(path, lines=200, width=400):
    try:
        return [line.rstrip('\r\n')[:width] for line in path.read_text(encoding='utf-8', errors='replace').splitlines()[-lines:]]
    except OSError:
        return []


def _cli_log(entry):
    try:
        path = home() / 'cli.log'
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > 512 * 1024:
            path.replace(path.with_name('cli.log.1'))
        with path.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(entry, ensure_ascii=False, separators=(',', ':')) + '\n')
    except Exception:
        pass


def load_credentials():
    path = credentials_path()
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def save_credentials(value):
    path = credentials_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(value, ensure_ascii=False, indent=2).encode('utf-8')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(data)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def remember_user(saved, user):
    """Keeps the name saved at login in step with Dazi, so a rename shows up without logging in again."""
    name = (user or {}).get('name')
    # With DAZI_TOKEN the saved login may be someone else's; leave it alone.
    if not name or os.environ.get('DAZI_TOKEN') or not saved.get('token') or (saved.get('user') or {}).get('name') == name:
        return
    saved['user'] = {**(saved.get('user') or {}), 'name': name}
    try:
        save_credentials(saved)
        # The hooks cache the name (and the personal space's) for an hour; drop it so the next turn reads the new one.
        (credentials_path().parent / 'memory-space.json').unlink(missing_ok=True)
    except OSError:
        pass


def load_package_config(config_path=None):
    path = Path(config_path) if config_path else Path(__file__).resolve().parent.parent / 'config.json'
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        if config_path:
            raise ValueError(t('cli.core.configNotFound', path=config_path)) from None
        return {}
    return value if isinstance(value, dict) else {}


def platform_url(value, hint=None):
    url = urlsplit(str(value or ''))
    if url.scheme not in ('http', 'https') or not url.netloc or url.username or url.password or url.query or url.fragment:
        raise ValueError(t('cli.core.platformInvalid', hint=t('cli.core.hint.redownload') if hint is None else hint))
    return str(value).rstrip('/')


def clean_secret(value, label):
    value = str(value or '')
    if not value or '\r' in value or '\n' in value:
        raise ValueError(t('cli.core.secretInvalid', label=label))
    return value


# Every request to Dazi names the agent it is sent from (X-Dazi-Agent: claude / codex / dsh / antigravity / workbuddy), and only
# that, so the server can tell the agent is in use without any prompt. A hook sets it outright; unknown means no header.
REQUEST_AGENT = ['']
# And the Skill version it is (X-Dazi-Skill), so the server can count who still runs an old Skill or the old address.
REQUEST_SKILL = [None]
AGENT_DISPLAY_NAMES = {'doubao': 'Doubao', 'claude': 'Claude', 'codex': 'Codex', 'dsh': 'DeepSeek Harness', 'antigravity': 'Antigravity', 'workbuddy': 'WorkBuddy'}


def agent_headers(headers):
    # Every request to Dazi also says which language this run speaks (X-Dazi-Lang when DAZI_LANG set it,
    # Accept-Language otherwise), so what the server says comes back in it (docs/i18n.md).
    dazi_i18n.request_headers(headers)
    agent = REQUEST_AGENT[0] or sending_agent()
    if agent:
        headers['X-Dazi-Agent'] = agent
    if REQUEST_SKILL[0] is None:
        try:
            found = re.search(r'^version:\s*(\S+)', (Path(__file__).resolve().parent.parent / 'SKILL.md').read_text(encoding='utf-8'), re.M)
            found = found.group(1) if found else ''
        except OSError:
            found = ''
        REQUEST_SKILL[0] = found if re.fullmatch(r'[0-9A-Za-z.+-]{1,32}', found) else ''
    if REQUEST_SKILL[0]:
        headers['X-Dazi-Skill'] = REQUEST_SKILL[0]
    return headers


def http_json(opener, url, method='GET', body=None, token=None, timeout=60, secret=None):
    headers = agent_headers({'Accept': 'application/json'})
    if token:
        headers['Authorization'] = 'Bearer ' + token
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    hide = secret or token or ''
    try:
        with opener.open(Request(url, data=data, headers=headers, method=method), timeout=timeout) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        detail = error.read().decode('utf-8', errors='replace')
        if hide:
            detail = detail.replace(hide, '[REDACTED]')
        try:
            return error.code, json.loads(detail)
        except ValueError:
            return error.code, {'error': detail}
    except (URLError, TimeoutError, OSError) as error:
        raise RuntimeError(t('cli.core.unreachable', reason=getattr(error, 'reason', error))) from None


def personal_project_id(projects, wanted):
    if wanted:
        match = [p for p in projects if p.get('id') == wanted] or [p for p in projects if p.get('name') == wanted]
        if not match:
            raise ValueError(t('cli.core.noProjectAccess', project=wanted))
        return match[0]['id']
    if len(projects) == 1:
        return projects[0]['id']
    if not projects:
        raise ValueError(t('cli.core.noProjects'))
    raise ValueError(t('cli.core.manyProjects'))


def resolve_access(config_path=None, project=None, opener=None, search_scope=None):
    """Returns (platform, credential, projectId, mode) from the env, the personal login or the package."""
    opener = opener or build_opener(NoRedirect())
    package = load_package_config(config_path)
    saved = load_credentials()
    env_token = os.environ.get('DAZI_TOKEN')
    token = env_token or saved.get('token')
    wanted = project or os.environ.get('DAZI_PROJECT')
    if token:
        # A saved token only ever goes to the address it was issued by; DAZI_URL pairs with DAZI_TOKEN.
        platform = platform_url((os.environ.get('DAZI_URL') if env_token else None) or (None if env_token else saved.get('platformApiBaseUrl')) or package.get('platformApiBaseUrl'), t('cli.core.hint.relogin'))
        token = clean_secret(token, t('cli.core.label.personalToken'))
        wanted = wanted or saved.get('defaultProject') or package.get('projectId')
        status, me = http_json(opener, platform + '/auth/me', token=token, timeout=30)
        if status != 200:
            raise RuntimeError(me.get('error') or t('cli.core.tokenInvalid', status=status))
        remember_user(saved, me.get('user'))
        # The person's language setting lives with the account: kept here too, and spoken from now on.
        dazi_i18n.follow_account(me.get('locale'), keep=not env_token)
        projects = me.get('projects') or []
        if projects and (search_scope in ('all', 'duty') or (search_scope == 'auto' and not wanted and len(projects) > 1)):
            return platform, token, projects, 'personal'
        return platform, token, personal_project_id(projects, wanted), 'personal'
    if not package.get('credential'):
        raise ValueError(t('cli.core.notLoggedIn'))
    pid = package.get('projectId')
    if not isinstance(pid, str) or not PROJECT_ID.fullmatch(pid):
        raise ValueError(t('cli.core.projectIdInvalid'))
    if wanted and wanted != pid:
        raise ValueError(t('cli.core.projectCredentialOnly'))
    return platform_url(package.get('platformApiBaseUrl')), clean_secret(package.get('credential'), t('cli.core.label.projectCredential')), pid, 'project'


def outgoing_origin(agent, explicit_session=None):
    session_keys = {
        'claude': ('CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'),
        'codex': ('CODEX_THREAD_ID',),
        'antigravity': ('ANTIGRAVITY_CONVERSATION_ID',),
        'workbuddy': ('CODEBUDDY_SESSION_ID',),
        'dsh': ('DSH_SESSION_ID',),
    }
    session = explicit_session or next((os.environ[key] for key in session_keys.get(agent, ()) if os.environ.get(key)), None)
    return {'fromSession': session, 'fromCwd': os.getcwd()} if agent and session else {}



def record_sent_origin(result, payload):
    session = payload.get('fromSession')
    if not session or payload.get('fromAgent') != 'claude' or os.environ.get('DAZI_TOKEN'):
        return result
    message = result.get('message', result) if isinstance(result, dict) else {}
    mid = message.get('id', '') if isinstance(message, dict) else ''
    if not isinstance(mid, str) or not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', mid):
        return result
    try:
        credentials = load_credentials()
        user = (credentials.get('user') or {}).get('id')
        platform = credentials.get('platformApiBaseUrl')
        if user and platform:
            _write_json_unlocked(home() / 'sent-origins' / (mid + '.json'),
                                 {'user': user, 'platform': platform, 'session': session, 'cwd': payload['fromCwd']}, private=True)
    except (OSError, ValueError):
        pass  # Sending already succeeded. A missing local record uses normal duty routing.
    return result


def sending_agent():
    # What the Doubao watcher and its tasks do is Doubao's, wherever this Skill happens to be installed: never a Codex
    # or Claude seat's, and never the person speaking for themselves.
    if os.environ.get('DAZI_DOUBAO_TASK'):
        return 'doubao'
    clients = [('antigravity', ('ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT'), '/.gemini/'),
               ('codex', ('CODEX_THREAD_ID', 'CODEX_TOOL_CALL_ID'), '/.codex/'),
               ('workbuddy', ('CODEBUDDY_SESSION_ID',), '/.workbuddy/'),
               ('claude', ('CLAUDECODE',), '/.claude/'), ('dsh', ('DSH_SESSION_ID',), '/.dsh/')]
    for name, variables, _ in clients:
        if any(os.environ.get(key) for key in variables):
            return name
    here = Path(__file__).absolute().as_posix().lower()
    return next((name for name, _, directory in clients if directory in here), None)

def agent_session():
    agent = sending_agent()
    keys = {'codex':('CODEX_THREAD_ID',), 'antigravity':('ANTIGRAVITY_CONVERSATION_ID',),
            'dsh':('DSH_SESSION_ID',), 'workbuddy':('CODEBUDDY_SESSION_ID',),
            'claude':('CLAUDE_SESSION_ID','CLAUDE_CODE_SESSION_ID','CLAUDE_CONVERSATION_ID')}
    session = next((os.environ.get(key) for key in keys.get(agent, ()) if os.environ.get(key)), None)
    session = session or os.environ.get('DAZI_SESSION_ID')
    if not agent or not session:
        raise ValueError(t('cli.goal.noSession'))
    return agent, session

def home():
    return credentials_path().parent

def _read_json_unlocked(path, default=None):
    try:
        text = Path(path).read_text(encoding='utf8')
        if not text.strip():
            raise ValueError('empty json')
        return json.loads(text)
    except (OSError, ValueError):
        return default


def read_json(path, default=None):
    # A reader can observe the short interval between replace and reopening on Windows.
    for attempt in range(3):
        try:
            text = Path(path).read_text(encoding='utf8')
            if not text.strip():
                raise ValueError('empty json')
            return json.loads(text)
        except (PermissionError, ValueError):
            if attempt < 2:
                time.sleep(0.05)
                continue
            return default
        except OSError:
            return default


@contextmanager
def _goal_state_lock(path, strict=False, wait=5):
    lock_path = Path(str(path) + '.lock')
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(lock_path, 'a+b')
    try:
        if os.name == 'nt':
            import msvcrt
            # Windows can lock a byte beyond EOF. Writing it first races another process acquiring the lock.
        deadline = time.monotonic() + wait
        while True:
            try:
                if os.name == 'nt':
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except (BlockingIOError, OSError):
                if time.monotonic() >= deadline:
                    if strict:
                        raise TimeoutError(t('cli.goal.seatFileBusy'))
                    # Whoever holds it has been stuck for five seconds. Going on without the lock risks one lost
                    # update of this small file; failing here would lose the event or leave the seat behind.
                    goal_log(f'席位文件的锁 {wait:g} 秒没拿到，这次不等了：' + str(path))
                    break
                time.sleep(0.05)
        yield
    finally:
        try:
            if os.name == 'nt':
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        handle.close()


def _write_json_unlocked(path, value, private=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f'{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp')
    text = json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    if private or (isinstance(value, dict) and value.get('dutyKey')):
        # A duty seat holds its leader's key: written as credentials.json is, readable by its owner alone. The file put
        # in place keeps the mode it was made with, so every later write of the seat keeps it too. The mark a duty
        # leaves behind when it ends (duty_ended_mark) is written the same way.
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf8') as handle:
            handle.write(text)
        try:
            os.chmod(temp, 0o600)
        except OSError:
            pass
    else:
        temp.write_text(text, encoding='utf8')
    for attempt in range(10):
        try:
            os.replace(temp, path)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.05)


def write_json(path, value):
    with _goal_state_lock(path, strict=True):
        if value.get('agent') == 'codex' and 'pid' in value:
            current = _read_json_unlocked(path, {}) or {}
            same_seat = current.get('goal') == value.get('goal') and current.get('group') == value.get('group')
            if same_seat and current.get('pid'):
                if current['pid'] == value['pid']:
                    return  # launch already published this registration, possibly followed by a heartbeat.
                if process_alive(current['pid']):
                    value = {**current, **{k: value[k] for k in ('role', 'level') if k in value}}
        _write_json_unlocked(path, value)


def update_goal_state(path, updates, create=True):
    """create=False: a seat that is not there (any more) stays away; nothing is written and {} is answered. The hooks
    write so: a seat may be taken away between their look and their write, and a file made then would hold nothing but
    the turn (a remnant that would pass for a seat)."""
    with _goal_state_lock(path):
        state = _read_json_unlocked(path, {}) or {}
        if not state and not create:
            return {}
        state.update(updates)
        _write_json_unlocked(path, state)
        return state


def remove_goal_state(path, expected=None, *, wait=5):
    """The lock file stays: taking it away while someone waits on it would hand out two locks for one seat.
    It is empty and there is one per seat ever taken on this machine."""
    path = Path(path)
    if isinstance(expected, tuple):
        group, goal = expected
        expected = {'group': group, 'goal': goal}
    with _goal_state_lock(path, strict=bool(expected), wait=wait):
        if expected:
            seat = _read_json_unlocked(path) or {}
            if not isinstance(seat, dict) or any(seat.get(k) != v for k, v in expected.items()):
                return False
        for attempt in range(10):
            try:
                path.unlink()
                return True
            except FileNotFoundError:
                return False
            except PermissionError:
                time.sleep(0.05)
        return False



def process_alive(pid):
    if not pid:
        return False
    if os.name != 'nt':
        try:
            os.kill(int(pid), 0)
        except (OSError, ValueError):
            return False
        proc_stat = Path(f'/proc/{int(pid)}/stat')
        if proc_stat.exists():
            try:
                state = proc_stat.read_text(encoding='utf-8').rsplit(') ', 1)[1].split(' ', 1)[0]
                return state != 'Z'
            except (OSError, UnicodeDecodeError, IndexError):
                return True
        try:
            result = subprocess.run(['ps', '-o', 'stat=', '-p', str(int(pid))],
                                    capture_output=True, text=True, check=False)
            status = result.stdout.strip()
            return not status.startswith('Z') if status else False
        except (OSError, subprocess.SubprocessError):
            return True
    import ctypes
    handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, int(pid))
    if not handle:
        return False
    try:
        code = ctypes.c_ulong()
        ok = ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
        return bool(ok and code.value == 259)
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)


GOAL_WAIT_STEP_SECONDS = 3
GOAL_WAIT_MAX_BACKOFF_SECONDS = 10
GOAL_RESUME_GAP_SECONDS = 60
GOAL_NOT_FOUND_LIMIT = 3
GOAL_NOT_FOUND_INTERVAL = 3
GOAL_CODEX_RESUME_ATTEMPTS = 3
GOAL_ENDING_HINT = t('cli.goal.agent.endingHint')
# The same in each language: the hooks recognise one said before the language changed.
GOAL_ENDING_HINTS = dazi_i18n.variants('cli.goal.agent.endingHint')
GOAL_WAIT_MAX_SECONDS = 7200
DUTY_WAIT_MAX_SECONDS = 86400
GOAL_WAIT_MAX_SCAN_CONTINUATIONS = 100
GOAL_CODEX_RESUME_AFTER_SECONDS = 3 * 60
GOAL_CODEX_RESUME_MAX_SECONDS = 10 * 60


def _goal_http_status(error):
    match = re.search(r'HTTP\s+(\d+)', str(error))
    return int(match.group(1)) if match else None


GOAL_WAKE_HEAD = t('cli.goal.agent.wakeHead')
GOAL_WAKE_HEADS = dazi_i18n.variants('cli.goal.agent.wakeHead')
# 值守 starts with these words, which the desktop client sends in the language of its own interface (and names the
# session it starts after them): a protocol with the client, not words to translate. Either language's counts.
DUTY_START_PHRASES = {'zh-CN': '开始搭子值守', 'en': 'Start Dazi duty'}
DUTY_SESSION_NAMES = {'zh-CN': '搭子值守', 'en': 'Dazi duty'}
DUTY_START_PHRASE = DUTY_START_PHRASES[dazi_i18n.locale()]


def goal_wake_message(group):
    return GOAL_WAKE_HEAD + t('cli.goal.agent.wakeBody', group=group)


def _codex_resume_env():
    env = os.environ.copy()
    for key in list(env):
        if key.startswith(('CLAUDE', 'ANTHROPIC', 'CODEX_COMPANION')) or key == 'DAZI_SESSION_ID':
            env.pop(key, None)
    return env


CODEX_SKIP_GIT_FLAG = '--skip-git-repo-check'
_codex_skip_git = {}


def codex_resume_skips_git_check(binary):
    """Whether to pass --skip-git-repo-check on exec resume. Without it a resume run from a folder that is neither a
    git repository nor trusted fails at once ("Not inside a trusted directory"). It is passed until this program
    refuses it once; then the watcher calls it again the old way at once and remembers (see _codex_flag_rejected).
    Nothing is run to find out: a probe would run whatever the seat names one more time."""
    return _codex_skip_git.get(binary, True)


def _codex_flag_rejected(process):
    """A codex too old for the flag: its argument parser (clap) exits 2 and names exactly this flag as unexpected.
    Any other failure, or other words that merely mention the flag, is not taken for an old codex."""
    if getattr(process, 'returncode', None) != 2 or not getattr(process, 'zy_skip_git', False):
        return False
    reader = getattr(process, 'zy_reader', None)
    if reader is not None:
        reader.join(timeout=2)
    tail = b''.join(getattr(process, 'zy_tail', []) or []).decode('utf-8', 'replace')
    return re.search(r"(?m)^error: unexpected argument '" + re.escape(CODEX_SKIP_GIT_FLAG) + r"' found", tail) is not None


def _codex_last_line(process):
    reader = getattr(process, 'zy_reader', None)
    if reader is not None:
        reader.join(timeout=2)
    tail = b''.join(getattr(process, 'zy_tail', []) or []).decode('utf-8', 'replace')
    lines = [line.strip() for line in tail.splitlines() if line.strip()]
    return lines[-1][:200] if lines else ''


def _codex_session_dir(session):
    """The folder the session was started in, as the watcher registered it; resuming from there keeps the folder's
    trust and AGENTS.md. Nothing usable means the watcher's own folder, as before."""
    try:
        folder = (read_json(goal_state_path('codex', session), {}) or {}).get('cwd')
    except Exception:
        folder = None
    return folder if folder and os.path.isdir(folder) else None


def _start_codex_resume(binary, session, message):
    kwargs = {'stdin': subprocess.PIPE, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.PIPE,
              'close_fds': True, 'env': _codex_resume_env()}
    if os.name == 'nt':
        kwargs['creationflags'] = 0x08000000
    else:
        kwargs['start_new_session'] = True
    folder = _codex_session_dir(session)
    if folder:
        kwargs['cwd'] = folder
    skip_git = codex_resume_skips_git_check(binary)
    command = [binary, 'exec', 'resume'] + ([CODEX_SKIP_GIT_FLAG] if skip_git else []) + [session, '-']
    process = subprocess.Popen(command, **kwargs)
    process.zy_skip_git = skip_git
    # Only the last couple of kilobytes of what codex says are kept, in memory: enough to log why it failed,
    # never the turn itself.
    tail = []
    def drain(stream=process.stderr):
        try:
            for chunk in iter(lambda: stream.read(1024), b''):
                tail.append(chunk)
                while len(tail) > 2:
                    tail.pop(0)
        except (OSError, ValueError):
            pass
    if process.stderr is not None:
        process.zy_tail = tail
        process.zy_reader = threading.Thread(target=drain, daemon=True)
        process.zy_reader.start()
    try:
        process.stdin.write((message + '\n').encode('utf-8'))
        process.stdin.close()
    except Exception:
        _stop_codex_resume(process, '写入唤醒消息失败')
        raise
    return process


_codex_turn_records = {}


def _codex_record_active(session):
    """Read only lifecycle records in this session's transcript, incrementally. Hook turn flags can be stale
    when a desktop turn is still running; the transcript's matching completion is the authoritative boundary."""
    if not isinstance(session, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', session):
        return None
    root = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
    key = (str(root), session)
    record = _codex_turn_records.get(key)
    try:
        if record is None or not record['path'].exists():
            path = next(root.glob(f'**/rollout-*-{session}.jsonl'), None)
            if path is None:
                return None
            record = {'path': path, 'offset': 0, 'turn': None, 'active': None, 'at': 0, 'inode': path.stat().st_ino}
            _codex_turn_records[key] = record
        stat = record['path'].stat()
        if stat.st_size < record['offset'] or stat.st_ino != record['inode']:
            record.update(offset=0, turn=None, active=None, at=0, inode=stat.st_ino)
        with record['path'].open('rb') as stream:
            stream.seek(record['offset'])
            while True:
                start = stream.tell()
                line = stream.readline()
                if not line or not line.endswith(b'\n'):
                    record['offset'] = start
                    break
                record['offset'] = stream.tell()
                if not any(marker in line for marker in (b'"task_started"', b'"task_complete"', b'"turn_aborted"')):
                    continue
                try:
                    item = json.loads(line)
                    payload = item.get('payload') or {}
                    kind = payload.get('type')
                    turn = payload.get('turn_id')
                    if item.get('type') != 'event_msg' or not turn:
                        continue
                    if kind == 'task_started':
                        at = datetime.fromisoformat(item['timestamp'].replace('Z', '+00:00')).timestamp()
                        record.update(turn=turn, active=True, at=at)
                    elif kind in ('task_complete', 'turn_aborted') and turn == record['turn']:
                        record.update(active=False, at=datetime.fromisoformat(item['timestamp'].replace('Z', '+00:00')).timestamp())
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
        if not 0 <= time.time() - record['at'] < 2 * 60 * 60:
            return None
        return record['active']
    except OSError:
        return None


def _goal_turn_active(state):
    recorded = _codex_record_active(state.get('session'))
    if recorded is True:
        return True
    if state.get('turn') != 'active':
        return False
    try:
        at = float(state.get('turnAt'))
        if recorded is False:
            root = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
            record = _codex_turn_records.get((str(root), state.get('session')), {})
            if record.get('at', 0) >= at:
                return False
        return 0 <= time.time() - at < 2 * 60 * 60
    except (TypeError, ValueError):
        return False


def _seat_not_found(path, missing, goal, duty=None, wait_pid=None):
    """duty: the duty the asking seat stands for (None for any other seat). A seat a later duty of the same session
    wrote meanwhile is not this one: it is neither counted nor removed. A duty's seat that goes leaves the mark that its
    duty has ended first (duty_seat_end), so that the session is never without both."""
    with _goal_state_lock(path):
        state = _read_json_unlocked(path)
        if not state:
            return True
        if state.get('goal') != goal or state.get('duty') != duty:
            return False
        if wait_pid is not None and state.get('waitPid') not in (None, wait_pid):
            # A later doorbell of this duty holds the seat: what this one was answered is not its to count.
            return False
        if missing:
            now = time.time()
            if state.get('missingCount') and 0 <= now - state['missingAt'] < GOAL_NOT_FOUND_INTERVAL:
                return False
            state.update(missingAt=now, missingCount=state.get('missingCount', 0) + 1)
            if state['missingCount'] >= GOAL_NOT_FOUND_LIMIT:
                if state.get('duty') and not _duty_end_locked(Path(path), state):
                    return False
                Path(path).unlink(missing_ok=True)
                return True
        elif state.pop('missingCount', None) is not None:
            state.pop('missingAt', None)
        else:
            return False
        _write_json_unlocked(path, state)
        return False


def wait_goal_events(client, agent, session, seat_path, max_seconds=GOAL_WAIT_MAX_SECONDS, client_factory=None, initial_cursor=None, peek=True, fresh=False, duty_rewake=None, generation=False, doorbell=False):
    """Ask the service until something is there for this seat, the goal ends or the time is up.

    peek: the watcher and the hook only look, so that they wake the agent once per event: they start after whatever was
    already announced (notified). The agent's own goal-wait takes: it starts at what it has taken (cursor), or what was
    announced to it would be skipped. Nothing here moves either mark; the caller does, but for a doorbell. A duty
    seat's items are not on the cursor: a look that finds only those a wake not yet taken told of looks again a step
    later (duty_wake_known, duty_rewake its rewake).
    generation: the duty the caller read the seat as (duty_generation), checked before the first request too; left out,
    the seat as first read here.
    doorbell: a duty seat's background goal-wait (DUTY_DOORBELL_AGENTS), one at a time: it is this process's own
    (waitPid) until a later one takes its place, and then ends without a word (doorbellReplaced). What it found is told
    only after a check under the seat's lock, that nothing was taken since it looked and nobody told it already; the
    wake is noted there in the same step (notified, dutyWoken)."""
    started = time.monotonic()
    deadline = started + max(0, float(max_seconds))
    delay = max(0, float(GOAL_WAIT_STEP_SECONDS))
    refreshed = False
    cursor = int(initial_cursor) if initial_cursor is not None else 0
    first_read = True
    last_wall = time.time()
    scan_continuations = 0
    # A duty seat's wait is for that duty alone (duty_generation): once another duty of the same session has written the
    # seat, this wait is over, and nothing of the later duty is asked for or taken in its name.
    while True:
        state = read_json(seat_path, {}) or {}
        if not state:
            return 'ended', {'goal': {'state': 'closed'}, 'seatMissing': True}
        if generation is False:
            generation = duty_generation(state)
        elif generation is not None and duty_generation(state) != (tuple(generation) if generation else generation):
            return 'ended', {'goal': {'state': 'closed'}, 'superseded': True}
        if doorbell and state.get('waitPid') != os.getpid():
            return 'ended', {'doorbellReplaced': True}
        if state.get('role') == 'lead' and not peek:
            revive_codex_watchers(exclude_session=session if agent == 'codex' else None)
        if first_read and initial_cursor is not None:
            cursor = int(initial_cursor)
        else:
            cursor = max(cursor, int(state.get('cursor') or 0), int(state.get('notified') or 0) if peek else 0)
        first_read = False
        group = str(state.get('group') or '')
        turn_at = state.get('turnAt')
        try:
            turn_age = time.time() - float(turn_at)
        except (TypeError, ValueError):
            turn_age = float('inf')
        busy = None
        if state.get('turn') == 'active' and 0 <= turn_age < 2 * 60 * 60:
            busy = 1
        elif state.get('turn') == 'idle' or state.get('turn') == 'active':
            busy = 0
        hold = 0 if max_seconds == 0 else min(25, max(0, deadline - time.monotonic()))
        asked = time.monotonic()
        try:
            if client is None:
                if not client_factory:
                    raise RuntimeError(t('cli.goal.noClient'))
                client = client_factory()
            query = {'agent': agent, 'session': session, 'after': cursor, 'hold': hold, 'peek': 1 if peek else 0}
            if fresh:
                # A watcher that has just started: what an earlier one looked at but nobody took is told again.
                # A service without it ignores the parameter.
                query['fresh'] = 1
            if busy is not None:
                query['busy'] = busy
            # A duty seat's wait, its watcher's look included, shows the key duty-start was given; any other seat's
            # request is what it always was.
            key = duty_key_headers(state)
            result = client.goal(quote(group, safe='') + '/goal/wait', 'GET', query=query,
                                 timeout=max(40, int(hold) + 30), **({'extra_headers': key} if key else {}))
        except Exception as error:
            status = _goal_http_status(error)
            if status == 401 and not refreshed and client_factory:
                _seat_not_found(seat_path, False, state.get('goal'), state.get('duty'), wait_pid=os.getpid() if doorbell else None)
                try:
                    client = client_factory()
                    refreshed = True
                    continue
                except Exception as recreate_error:
                    error = recreate_error
                    status = _goal_http_status(error)
            if doorbell and (read_json(seat_path, {}) or {}).get('waitPid') != os.getpid():
                # A later doorbell of this duty waits in its place: what this one was answered is not its to act on.
                return 'ended', {'doorbellReplaced': True}
            if status == 404:
                if _seat_not_found(seat_path, True, state.get('goal'), state.get('duty'), wait_pid=os.getpid() if doorbell else None):
                    return 'ended', {'error': str(error), 'status': status}
                if max_seconds == 0:
                    return 'timeout', {'retryMissing': True}
            else:
                _seat_not_found(seat_path, False, state.get('goal'), state.get('duty'), wait_pid=os.getpid() if doorbell else None)
            if status in (401, 403, 409):
                return 'ended', {'error': str(error), 'status': status}
            if max_seconds == 0 or time.monotonic() >= deadline:
                return 'timeout', None
            result = {'draining': True}
        else:
            _seat_not_found(seat_path, False, state.get('goal'), state.get('duty'), wait_pid=os.getpid() if doorbell else None)
            fresh = False
        wall = time.time()
        resumed = wall - last_wall > GOAL_RESUME_GAP_SECONDS
        last_wall = wall
        if result.get('draining'):
            if resumed and max_seconds > 0 and time.monotonic() < deadline:
                delay = GOAL_WAIT_STEP_SECONDS
                continue
            if max_seconds == 0 or time.monotonic() >= deadline:
                return 'timeout', result
            time.sleep(min(delay, max(0, deadline - time.monotonic())))
            delay = min(GOAL_WAIT_MAX_BACKOFF_SECONDS, max(3, delay * 2 or 3))
            continue
        cursor = max(cursor, int(result.get('cursor') or cursor))
        if result.get('scanMore') and not peek:
            scan_continuations += 1
            if scan_continuations > GOAL_WAIT_MAX_SCAN_CONTINUATIONS:
                result['scanLimit'] = True
                return 'timeout', result
            # A non-hanging request gets another short request immediately. The cursor has already advanced.
            continue
        result.pop('scanMore', None)
        if not result.get('events') and hold and time.monotonic() - asked < min(1, GOAL_WAIT_STEP_SECONDS):
            # The service is meant to hold the request; one that answers at once with nothing must not be asked in a spin.
            time.sleep(min(1, GOAL_WAIT_STEP_SECONDS))
        quiet = (result.get('events') and peek and not result.get('replaced') and result.get('goal', {}).get('state') == 'running'
                 and duty_wake_known(state, result, duty_rewake))
        if result.get('events') and doorbell and not quiet and not result.get('replaced') and result.get('goal', {}).get('state') == 'running':
            # A doorbell rings once for what it found, and only as the seat is now: told and noted in one step under its
            # lock. Not when a later doorbell has taken its place, nor when something was taken since it looked (what
            # it found may be gone), nor when another doorbell has told of it already; then it looks again.
            with _goal_state_lock(seat_path):
                current = _read_json_unlocked(seat_path) or {}
                replaced = current.get('waitPid') != os.getpid()
                moved = duty_generation(current) != (tuple(generation) if generation else generation) or current.get('takenAt') != state.get('takenAt')
                told = not replaced and not moved and duty_wake_known(current, result, duty_rewake)
                if not (replaced or moved or told):
                    current.update({'notified': max(int(current.get('notified') or 0), cursor), **duty_wake_record(result, current.get('takenAt'))})
                    _write_json_unlocked(seat_path, current)
                    result['cursor'] = cursor
                    return 'event', result
            if replaced:
                return 'ended', {'doorbellReplaced': True}
            quiet = True
        if quiet:
            # Told already, and not taken yet: nothing to wake the leader for again. The service hands a duty item over
            # at once while it is there, so the next look waits a step.
            result['events'] = []
            if max_seconds == 0 or time.monotonic() >= deadline:
                result['cursor'] = cursor
                return 'timeout', result
            time.sleep(min(GOAL_WAIT_STEP_SECONDS, max(0, deadline - time.monotonic())))
            continue
        if result.get('events'):
            result['cursor'] = cursor
            # The last thing a goal says is that it is over: it is handed on like any event, and marked as the end.
            if result.get('goal', {}).get('state') in ('done', 'stopped', 'expired', 'closed'):
                result['ended'] = True
            return 'event', result
        if result.get('replaced') or result.get('goal', {}).get('state') in ('done', 'stopped', 'expired', 'closed'):
            result['cursor'] = cursor
            return 'ended', result
        if max_seconds == 0 or time.monotonic() >= deadline:
            result['cursor'] = cursor
            return 'timeout', result

def goal_client():
    """Goals are reached the way messages are: through the personal space, which is always there and always writable."""
    try:
        project = next((p['id'] for p in (personal_session()[3].get('projects') or []) if p.get('personalSpace')), None)
    except Exception:
        project = None
    return ContextClient(None, project) if project else ContextClient()


def goal_state_path(agent, session):
    safe = re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}')
    path = home() / 'goals' / (safe + '.json')
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


# 值守：a goal in the group only its owner is in, led by the owner's agent. What reaches it are other people's messages
# to the owner, each a duty item settled once, through its own commands (docs/duty-mode.md).
# Who may lead a duty: a client that can wait for what comes in and be woken for it, the ways goal-start's leader and
# goal-join's seats do (docs/design/goals.zh-CN.md §5): Claude and WorkBuddy with goal-wait in the background, Codex with its
# watcher queueing a line into the session (goal-watch), Antigravity in its Stop hook. The service keeps the same list
# (duty.mjs DUTY_LEAD_AGENTS). Any other client (DeepSeek Harness, Doubao: nothing of theirs waits) is refused here
# before anything is asked, and by the service too (DUTY_AGENT_UNSUPPORTED). The same list tells a duty session by its
# seat file (in_duty_session, the hooks). Only Claude is started behind the duty's command gate (hook duty-gate); a
# duty led by any other client is said to have no such limit, from its start to its end.
DUTY_AGENTS = ('claude', 'codex', 'antigravity', 'workbuddy')
DUTY_LEAD_AGENTS = DUTY_AGENTS
DUTY_AGENT_NAMES = {'claude': 'Claude', 'codex': 'Codex', 'antigravity': 'Antigravity', 'workbuddy': 'WorkBuddy'}
DUTY_AGENT_REFUSAL = t('cli.duty.agent.agentRefusal', agents=t('cli.core.listSeparator').join(DUTY_AGENT_NAMES[agent] for agent in DUTY_LEAD_AGENTS),
                       phrase=DUTY_START_PHRASE)
DUTY_AGENT_UNSUPPORTED = 'DUTY_AGENT_UNSUPPORTED'
# A seat that already belongs to another goal is not taken over by a duty: that goal would lose its seat unawares.
DUTY_SEAT_TAKEN = t('cli.duty.agent.seatTaken', phrase=DUTY_START_PHRASE)
# When a duty ends (duty-stop, or goal-wait told it is over), its session is still taken for a duty session until its
# person speaks again (the UserPromptSubmit hook takes the mark away): the agent cannot stop the duty and go on to
# anything else in the same breath, and what it says in that last turn is not the owner's to keep. A mark nobody came
# back to is forgotten after a week. The mark holds this command line on this machine only (in_duty_session, the
# hooks): whatever else the session may do is its client's matter. A session the Dazi client started behind the gate
# (the seat says gated: true) is told when its duty ends that it is over (DUTY_GATED_OVER), not to wait for anyone.
DUTY_ENDED_SUFFIX = '.duty-ended'
DUTY_ENDED_SECONDS = 7 * 24 * 3600
DUTY_ITEMS_KEPT = 50
DUTY_ITEM_ACTIONS = {'duty-reply': 'reply', 'duty-escalate': 'escalate', 'duty-decline': 'decline', 'duty-skip': 'skip'}
DUTY_EVENT_TYPES = ('duty', 'duty-answer', 'duty-cancel')
DUTY_SETTLE = t('cli.core.listSeparator').join(('duty-reply', 'duty-escalate', 'duty-decline', 'duty-skip'))
# The leader's key: given by duty/start, kept in the seat file and nowhere else, shown on the requests only the leader
# may make (the four that settle an item, and the seat's wait). Never printed, never logged.
DUTY_KEY_HEADER = 'X-Dazi-Duty-Key'
DUTY_KEY_MISSING = t('cli.duty.keyMissing')
# A duty seat may act on its items and inspect or wait on its own goal.
DUTY_ALLOWED_COMMANDS = ('duty-start', 'duty-stop', 'duty', 'duty-reply', 'duty-escalate', 'duty-decline', 'duty-skip',
                         'goal-wait', 'goal', 'search', 'read')
# Older Skills may still attempt these. They can receive a stop/ended notice, never lookup results.
DUTY_FORMER_LOOKUPS = ('browse', 'taxonomy', 'resolve', 'directory', 'agents', 'projects')
# Run by the client's own hooks and by the watcher goal-wait keeps for a Codex seat, never typed by the agent. The duty
# seat needs them as any seat does; the client's allow rules for a duty session do not name them.
DUTY_MACHINE_COMMANDS = ('hook', 'goal-watch')
DUTY_REFUSAL = t('cli.duty.agent.refusal')
DUTY_ITEM_SWITCH_REFUSAL = t('cli.duty.dispatch.switch')
# The key a dispatched item's session proves itself with (handed to it by the 搭子 client in DAZI_DUTY_ITEM_KEY,
# from POST duty/items/:id/route). Sent on its item's requests only, never printed.
DUTY_ITEM_KEY_HEADER = 'X-Dazi-Duty-Item-Key'
DUTY_ITEM_KEY_MISSING = t('cli.duty.dispatch.missing')
# Every variable a client names its session by. A duty session is told by all of them, not only by the one this client
# would go by: a variable put in front of a command does not make a duty session pass for another.
DUTY_SESSION_VARIABLES = ('CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CONVERSATION_ID', 'CODEX_THREAD_ID',
                          'ANTIGRAVITY_CONVERSATION_ID', 'DSH_SESSION_ID', 'CODEBUDDY_SESSION_ID', 'DAZI_SESSION_ID')
# The person has spoken since this duty ended: the duty they came back from, so that a wait that only finds the seat
# gone later on (duty-stop took it, and left its own mark) does not mark that duty once more (duty_ended_mark).
DUTY_BACK_SUFFIX = '.duty-back'

# 值守的关卡 (hook duty-gate): the desktop client starts a duty session with a PreToolUse hook in the settings it hands
# Claude (python "<this file>" hook duty-gate). Claude asks it before every tool call. A shell command goes through only
# when the whole of it is one plain call of this very file, with a subcommand a duty session may run; any other tool is
# left to the tools the client starts Claude with. Refused, or anything it cannot read: exit 2, which Claude takes for
# "blocked", what is written to stderr going to the model. It asks nothing of the network and reads nothing but its input.
# The refusal is all the agent is told: besides a text it put in a way the gate does not take, what it most often tries
# is to read a file, above all the output file of its background goal-wait, which it is told of when that ends.
DUTY_GATE_REFUSAL = t('cli.duty.agent.gateRefusal')
DUTY_GATE_SHELLS = ('Bash', 'PowerShell')
# Left by the gate when it lets duty-start through, read (and taken away) by that duty-start: this duty is held to its
# commands. Only a mark this recent counts.
DUTY_GATE_SUFFIX = '.duty-gate'
DUTY_GATE_SECONDS = 300
# What the gate takes in: the hook's input at most this long, a command at most this many characters. Anything longer
# is refused before it is read any further.
DUTY_GATE_INPUT_MAX = 64 * 1024
DUTY_GATE_COMMAND_MAX = 16000
# Tools other than the two shells that a duty session may use: the Dazi Skill (only that one, named in the Skill tool's
# input as skill, as Claude Code 2.1.332 hands it to PreToolUse), and ending the conversation. Any other tool is refused.
DUTY_GATE_SKILL = 'dazi'
DUTY_GATE_FREE_TOOLS = ('EndConversation',)
# A bare word is made of these and nothing else: ASCII letters and digits with . _ , : / = + -, and beyond ASCII only
# letters, marks, numbers, punctuation and symbols (unicodedata categories L, M, N, P, S): no control character (C0, C1,
# U+0085), no space of any kind (U+00A0, U+3000, U+2028 and the like), nothing invisible or that turns text around
# (format characters: U+200B-U+200F, U+202A-U+202E, U+2060-U+206F, U+FEFF), and none of PowerShell's typographic quotes.
DUTY_GATE_WORD_ASCII = frozenset('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._,:/=+-')
DUTY_GATE_WORD_KINDS = ('L', 'M', 'N', 'P', 'S')
DUTY_GATE_QUOTE_MARKS = frozenset(chr(code) for code in range(0x2018, 0x201f))
# Never inside a quoted text either: C1 controls (U+0085 among them), the line and paragraph separators, and the
# invisible and direction marks. Plain line breaks there go by each shell's rule (duty_gate_command).
DUTY_GATE_QUOTED_BAD = re.compile('[\x80-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]')
DUTY_UNGATED = t('cli.duty.agent.ungated')
# A session the Dazi client started behind the gate is for the duty alone: once the duty is over, so is the session.
DUTY_GATED_OVER = t('cli.duty.agent.gatedOver')
# The same for a client Dazi has no gate for yet: said once at duty-start, by name.
DUTY_UNGATED_CLIENT = t('cli.duty.agent.ungatedClient')
# And at the head of what every goal-wait hands such a duty's leader, so that it stays in view the whole duty long.
DUTY_UNGATED_WAIT = t('cli.duty.agent.ungatedWait')
# A duty item stays where it is until the leader takes it (goal-wait, peek=0): every look (the Codex watcher's, the
# Antigravity hook's, peek=1) finds it again until then. Each is told by one wake; a look that finds only what a wake the
# leader has not taken yet told of tells nothing (duty_wake_known). The Antigravity hook tells it again after this long.
DUTY_REWAKE_SECONDS = 10 * 60
# How Claude and WorkBuddy wait on a duty seat: goal-wait in the background as a doorbell. It only looks (peek), as the
# Codex watcher and the Antigravity hook do, and ends once there is something; the agent then takes it with goal-wait
# --timeout 0 in the foreground and reads what that prints. A duty session the Dazi client started runs no command but
# the duty's, so it cannot read the output file a background command leaves (measured 12-01 on real Claude): whatever
# a background wait handed over there would be lost to it (what it took, how each is to be handled, that it is over).
DUTY_DOORBELL_AGENTS = ('claude', 'workbuddy')


def duty_doorbell_hint(target):
    """What a doorbell agent is told to do once its background goal-wait has ended: something came, the duty is over,
    or something went wrong; the foreground goal-wait says which."""
    return t('cli.duty.agent.doorbellHint', vault=agent_vault(), target=target)


# What a doorbell that a later one of the same duty took the place of says as it goes (wait_goal_events, doorbell).
DUTY_DOORBELL_REPLACED = t('cli.duty.agent.doorbellReplaced')


def duty_back_text(target, seat_path=None):
    """What a doorbell agent is told once it has dealt with what it took: to put its doorbell back; or, while one of
    this duty's doorbells waits already (the seat's waitPid is alive), to end its turn, so that no second one is put
    up beside it."""
    seat = (read_json(seat_path, {}) or {}) if seat_path else {}
    if process_alive(seat.get('waitPid')):
        return t('cli.duty.agent.backEnd')
    return t('cli.duty.agent.backPut', vault=agent_vault(), target=target, hint=duty_doorbell_hint(target))
# One argument after the subcommand: a bare word with nothing any shell acts on (PowerShell takes the typographic quotes
# for quotes, @ for splatting), or a text in single quotes ('' is one quote inside it; line breaks and anything else
# may be in it). Nothing else, and only spaces or tabs between them.
DUTY_GATE_WORD = r'''[^\s'"`$;|&<>(){}\[\]#*?!~%^\\@\u2018-\u201e\x00-\x1f\x7f]+'''
DUTY_GATE_QUOTED = r"'(?:[^']|'')*'"
DUTY_GATE_ARGUMENT = '(?:' + DUTY_GATE_WORD + '|' + DUTY_GATE_QUOTED + ')'
DUTY_GATE_REST = re.compile(r'([a-z-]+)((?:[ \t]+' + DUTY_GATE_ARGUMENT + r')*)[ \t]*')
DUTY_GATE_PART = re.compile(r'[ \t]+(' + DUTY_GATE_ARGUMENT + ')')


def duty_gate_heads():
    """How a plain call of this very file starts: python, a space, its absolute path in double quotes, a space. The path
    as it is and as it resolves; on Windows each with backslashes and with forward slashes."""
    heads = set()
    for path in {os.path.abspath(__file__), str(Path(__file__).resolve())}:
        for spelled in ((path, path.replace('\\', '/')) if os.name == 'nt' else (path,)):
            heads.add(f'python "{spelled}" ')
    return heads


def duty_gate_word(word):
    """Whether a bare word is made only of what a bare word may hold (DUTY_GATE_WORD_ASCII, DUTY_GATE_WORD_KINDS)."""
    return all(char in DUTY_GATE_WORD_ASCII or ord(char) > 0x7f and char not in DUTY_GATE_QUOTE_MARKS and
               unicodedata.category(char)[0] in DUTY_GATE_WORD_KINDS for char in word)


def duty_download_root():
    suffix = f'-{os.getuid()}' if hasattr(os, 'getuid') else ''
    return Path(tempfile.gettempdir()).resolve() / ('dazi-duty-attachments' + suffix)


def duty_download_args(parts):
    if len(parts) != 3 or parts[1] != '--save' or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,127}', parts[0]):
        return False
    path = Path(parts[2])
    root = duty_download_root()
    try:
        return path.is_absolute() and path == root and path.resolve() == root
    except (OSError, RuntimeError, ValueError):
        return False


# 值守读附件：客户端起的值守会话只有命令行和技能两种工具，没有读文件，也不放行
# message --save（桌面端 duty_permission_args），附件下下来也打不开。所以文字类附件由这条命令自己从值守的下载口
# 取回，全文直接印进事项；别的类型照旧列名字，说清怎么办。
DUTY_TEXT_SUFFIXES = frozenset(('.md', '.markdown', '.txt', '.text', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml',
                                '.xml', '.html', '.htm', '.log', '.ini', '.toml', '.conf', '.sql', '.py', '.js', '.mjs',
                                '.ts', '.css', '.sh', '.srt', '.vtt'))
# 一份文字附件最多读这么大；超过的当读不了，照旧列名字。
DUTY_TEXT_FILE_MAX = 2 * 1024 * 1024
# 一次输出里印多少字的附件：Claude Code 命令行输出过长会只给开头、把全文存成文件，值守会话又读不了那个文件。
DUTY_TEXT_PAGE = 12000


def duty_text_attachment(name, size=None):
    """Whether an attachment is a text file a duty session is given whole (by its name, and small enough)."""
    if not isinstance(name, str) or (isinstance(size, int) and size > DUTY_TEXT_FILE_MAX):
        return False
    return Path(name).suffix.lower() in DUTY_TEXT_SUFFIXES


def duty_decode_text(raw):
    """The words of a text file (UTF-8, else GB18030, as Windows saves Chinese text), None when it is not text."""
    if b'\x00' in raw:
        return None
    for encoding in ('utf-8-sig', 'gb18030'):
        try:
            return raw.decode(encoding).replace('\r\n', '\n')
        except UnicodeDecodeError:
            continue
    return None


def duty_attachment_texts(client, message_id, options):
    """The file attachments of a duty item's original, in order, as [(name, text)], text None for one not given whole
    (not a text file, too large, or not fetched). Fetched through the duty's own download route with this seat's key
    (options as for message --save), each into a folder of its own under duty_download_root, removed right after.
    None when the list itself could not be had: then the item says what it said before."""
    if not message_id or not (options.get('extra_headers') if isinstance(options, dict) else None):
        return None
    try:
        found = client.call('duty/items/by-message/' + quote(str(message_id), safe=''), **options)
        found = found.get('item') if isinstance(found, dict) and isinstance(found.get('item'), dict) else found
        files = [a for a in (found or {}).get('attachments') or [] if isinstance(a, dict) and a.get('kind') == 'file']
        ids = [i for i in (found or {}).get('fileIds') or [] if isinstance(i, str)]
        root = duty_download_root()
        root.mkdir(mode=0o700, exist_ok=True)
        if root.resolve() != root or (hasattr(os, 'getuid') and (root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077)):
            return None
    except Exception:
        return None
    texts = []
    for attachment, file_id in zip(files, ids):
        name, text = str(attachment.get('fileName') or file_id), None
        if duty_text_attachment(name, attachment.get('fileSize')):
            folder = tempfile.mkdtemp(dir=root)
            try:
                saved = client.download(file_id, folder, message_id=str(message_id), duty=options)
                with open(saved['path'], 'rb') as handle:
                    raw = handle.read(DUTY_TEXT_FILE_MAX + 1)
                text = duty_decode_text(raw) if len(raw) <= DUTY_TEXT_FILE_MAX else None
            except Exception:
                text = None
            finally:
                shutil.rmtree(folder, ignore_errors=True)
        texts.append((name, text))
    return texts


def duty_attachment_page(texts, start=0, size=DUTY_TEXT_PAGE):
    """The readable attachments joined into one text, and the part of it from start, at most size characters:
    (part, end, total). end is where the next part begins (== total once all of it is out)."""
    whole = '\n\n'.join(t('cli.duty.files.full', p1=name, p2=len(text), p3=text.strip(), p4=name)
                        for name, text in texts if isinstance(text, str))
    start = max(0, min(int(start or 0), len(whole)))
    end = min(len(whole), start + max(0, size))
    return whole[start:end], end, len(whole)


def duty_gate_command(tool, command):
    """The subcommand, when a shell command (tool: Bash or PowerShell) is one plain call of this file a duty session may
    run; None for anything else. The whole command is python "<this file>" <subcommand> [arguments], matched in full,
    the subcommand in DUTY_ALLOWED_COMMANDS, at most DUTY_GATE_COMMAND_MAX characters. Then each argument on its own: a
    bare word holds only what duty_gate_word allows; in a quoted text none of DUTY_GATE_QUOTED_BAD, Bash has no way to
    put a quote, nor a line break, in single quotes, and PowerShell ends a single-quoted text at a typographic single
    quote too. Nothing is parsed the way a shell would: whatever does not fit is refused. On Windows the head is
    compared without regard to case."""
    if tool not in DUTY_GATE_SHELLS or not isinstance(command, str) or len(command) > DUTY_GATE_COMMAND_MAX or \
            re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', command):
        return None
    folded = (lambda text: text.lower()) if os.name == 'nt' else (lambda text: text)
    head = next((head for head in duty_gate_heads() if folded(command[:len(head)]) == folded(head)), None)
    if head is None:
        return None
    match = DUTY_GATE_REST.fullmatch(command, len(head))
    if not match or match.group(1) not in (*DUTY_ALLOWED_COMMANDS, 'message'):
        return None
    for part in DUTY_GATE_PART.finditer(match.group(2)):
        word = part.group(1)
        if not word.startswith("'"):
            if not duty_gate_word(word):
                return None
            continue
        text = word[1:-1]
        if DUTY_GATE_QUOTED_BAD.search(text):
            return None
        if tool == 'Bash' and re.search(r"['\r\n]", text):
            return None
        if tool == 'PowerShell' and re.search(r'[\u2018-\u201b]', text):
            return None
    if match.group(1) == 'message':
        parts = [p.group(1)[1:-1] if p.group(1).startswith("'") else p.group(1) for p in DUTY_GATE_PART.finditer(match.group(2))]
        if not duty_download_args(parts):
            return None
    return match.group(1)


def duty_gate_path(agent, session):
    """Next to the seat file, named as it is: the gate let this session's duty-start through."""
    return home() / 'goals' / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + DUTY_GATE_SUFFIX)


def duty_gate():
    """hook duty-gate: reads the hook's input (JSON on stdin, at most DUTY_GATE_INPUT_MAX), says 0 (go on) or 2
    (refused, a line on stderr). The client hands it every tool call of a duty session. The input is first checked to be
    what Claude sends (tool_name a text, session_id not empty, tool_input an object), then each tool is judged: a shell
    command by duty_gate_command, the Skill tool when it loads the Dazi Skill alone, EndConversation as it is. Anything
    else, and whatever goes wrong on the way, is a refusal."""
    try:
        raw = sys.stdin.buffer.read(DUTY_GATE_INPUT_MAX + 1)
        if len(raw) > DUTY_GATE_INPUT_MAX:
            raise ValueError('hook input too long')
        payload = json.loads(raw.decode('utf-8-sig'))
        if not isinstance(payload, dict):
            raise ValueError('not what Claude gives a hook')
        tool, session, given = payload.get('tool_name'), payload.get('session_id'), payload.get('tool_input')
        if not (isinstance(tool, str) and tool and isinstance(session, str) and session and isinstance(given, dict)):
            raise ValueError('not what Claude gives a hook')
        if tool in DUTY_GATE_SHELLS:
            command = duty_gate_command(tool, given.get('command'))
            if command:
                if command == 'message' and not (read_json(goal_state_path('claude', session), {}) or {}).get('duty'):
                    raise ValueError(t('cli.duty.files.noSeat'))
                if command == 'duty-start':
                    # Only Claude is started with the gate (the Dazi client starts no other so): the seat duty-start
                    # writes is claude-<session>. The mark is this start's alone: a random value with the time, put in
                    # place whole, and taken by one duty-start only (duty_gate_taken).
                    _write_json_unlocked(duty_gate_path('claude', session), {'at': time.time(), 'nonce': secrets.token_hex(16)}, private=True)
                return 0
        elif tool == 'Read' and isinstance(given.get('file_path'), str):
            # Only files this live seat actually downloaded; no other local file or shell command.
            seat = read_json(goal_state_path('claude', session), {}) or {}
            path = Path(given['file_path'])
            if (seat.get('duty') and str(path) in seat.get('dutyFiles', []) and duty_download_root() in path.parents
                    and path.resolve() == path and path.is_file() and path.stat().st_nlink == 1):
                return 0
        elif tool == 'Skill':
            if given.get('skill') == DUTY_GATE_SKILL and isinstance(given.get('args', ''), str):
                return 0
        elif tool in DUTY_GATE_FREE_TOOLS:
            return 0
    except BaseException:
        pass
    try:
        sys.stderr.buffer.write(DUTY_GATE_REFUSAL.encode('utf-8'))
        sys.stderr.buffer.flush()
    except BaseException:
        pass
    return 2


def duty_gate_taken(agent, session):
    """Whether the gate let this very duty-start through: what the client reports of how this session was started,
    never a proof of anything and never a permission (whether the gate stays at its post afterwards is the client's
    matter). The mark is taken in one step, by moving it to a name only this process knows: of two duty-starts at once
    one gets it, and a move that fails is no mark. Taken, it counts when it carries the gate's random value and is at
    most DUTY_GATE_SECONDS old; it is removed either way, being for one duty-start."""
    path = duty_gate_path(agent, session)
    taken = path.with_name(f'{path.name}.{os.getpid()}.{secrets.token_hex(8)}.taken')
    try:
        os.replace(path, taken)
    except OSError:
        return False
    mark = _read_json_unlocked(taken, {}) or {}
    for attempt in range(10):
        try:
            taken.unlink(missing_ok=True)
            break
        except PermissionError:
            time.sleep(0.05)
        except OSError:
            break
    try:
        at = float(mark.get('at')) if isinstance(mark, dict) else None
    except (TypeError, ValueError):
        at = None
    nonce = mark.get('nonce') if isinstance(mark, dict) else None
    return at is not None and isinstance(nonce, str) and re.fullmatch(r'[0-9a-f]{32}', nonce) is not None and \
        -60 <= time.time() - at <= DUTY_GATE_SECONDS


def duty_key_valid(key):
    return isinstance(key, str) and re.fullmatch(r'[\x21-\x7e]{1,4096}', key) is not None


def duty_key_headers(seat):
    """The header a duty seat's own requests carry; nothing for any other seat, or a duty seat without a key."""
    key = seat.get('dutyKey') if isinstance(seat, dict) and seat.get('duty') else None
    return {DUTY_KEY_HEADER: key} if duty_key_valid(key) else {}


def duty_ended_path(agent, session):
    """Next to the seat file, named as it is: the mark of a duty that has ended in this session."""
    return home() / 'goals' / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + DUTY_ENDED_SUFFIX)


def duty_ended_mark(agent, session, duty_id=None, unless_back=False, gated=False, python=None):
    """Left when this session's duty seat is taken away because the duty is over: written as the seat itself is,
    readable by its owner alone. Never stops what removed the seat from finishing.
    unless_back: for a wait that only found the seat gone. Whoever took it (duty-stop) left its mark then; once the
    person has spoken since, that duty is over for them (duty_back), and marking it again would hold their own turn to
    the duty's commands. Looked at again after writing: the person may have come back while it was being written.
    gated: the seat said the Dazi client started this session behind the gate, for the duty alone (duty_ended_note)."""
    if not agent or not session:
        return False
    if unless_back and duty_id and duty_back(agent, session) == duty_id:
        return True
    try:
        # Put in place whole (no lock file is left for it): a reader sees the old mark or the new one.
        _write_json_unlocked(duty_ended_path(agent, session), {'agent': agent, 'session': session, 'duty': duty_id, 'at': time.time(),
                                                               **({'python': python} if python in ('python', 'python3') else {}),
                                                               **({'gated': True} if gated else {})}, private=True)
    except Exception as error:
        goal_log('值守结束的标记没写上：' + str(error))
        return False
    if unless_back and duty_id and duty_back(agent, session) == duty_id:
        duty_ended_clear(agent, session)
    return True


def duty_generation(seat):
    """Which duty a seat stands for: its duty and its goal (a later duty of the same session may take the same goal
    over). None for a seat that is not a duty's."""
    if not isinstance(seat, dict) or not seat.get('duty'):
        return None
    return (seat.get('duty'), seat.get('goal'))


def duty_seat_identity(path, seat):
    agent, _, session = Path(path).stem.partition('-')
    return seat.get('agent') or agent, seat.get('session') or session


def _duty_end_locked(path, seat):
    """Under the seat's lock (the caller holds it): the mark that this seat's duty has ended goes down first. Whether
    it did: a seat whose mark could not be written is left in place, or the session would be held by neither."""
    agent, _, session = Path(path).stem.partition('-')
    return duty_ended_mark(seat.get('agent') or agent, seat.get('session') or session, seat.get('duty'), gated=seat.get('gated') is True)


_ANY_DUTY_KEY = object()  # None is the expected key of a legacy seat without one.


def duty_seat_end(path, agent, session, generation, gated=False, wait_pid=None, python=None,
                  expect_key=_ANY_DUTY_KEY, expect_identity=None):
    """This duty is over in this session, as one step under the seat's lock: the mark that it has ended is written
    first, then the seat goes, so that at no moment is there neither (in_duty_session goes by either). Only this duty's
    own seat (generation, as duty_generation reads it): a seat a later duty of the same session has written is left as
    it is, and nothing is marked for the earlier one. With no seat left (duty-stop took it and marked it, or a wait
    finds it gone, or hears only late that the goal is over), the mark is written as duty_ended_mark does with
    unless_back, whatever the service's answer was: once the person has spoken since, that duty is not theirs to be held
    to again. Not when a mark of another duty is there already. The seat's lock is waited for, never gone on without:
    nothing is removed or marked then (the next wait or command tries again). Says whether this duty's seat was taken
    away.
    gated: whether the seat said it was behind the gate, for when no seat is left to say so (duty_ended_mark).
    wait_pid: a doorbell's own (its process): a seat a later doorbell of the same duty holds is left as it is."""
    path = Path(path)
    if not generation:
        return False
    try:
        with _goal_state_lock(path, strict=True, wait=5 if expect_key is _ANY_DUTY_KEY else 0):
            if wait_pid is not None and (_read_json_unlocked(path) or {}).get('waitPid') not in (None, wait_pid):
                return False
            return _duty_seat_end_locked(path, agent, session, generation, gated, python, expect_key, expect_identity)
    except TimeoutError:
        goal_log('值守席位的锁没拿到，这次没有收席位：' + str(path))
        return False


def _duty_seat_end_locked(path, agent, session, generation, gated, python=None, expect_key=_ANY_DUTY_KEY, expect_identity=None):
    """duty_seat_end's one step, with the seat's lock held by the caller."""
    seat = _read_json_unlocked(path)
    if expect_key is not _ANY_DUTY_KEY and (not seat or seat.get('dutyKey') != expect_key):
        return False
    if expect_identity is not None and duty_seat_owner(seat) != expect_identity:
        return False
    if seat:
        if duty_generation(seat) != tuple(generation):
            return False
        if not duty_ended_mark(agent, session, generation[0], gated=seat.get('gated') is True, python=seat.get('python')):
            return False
        for attempt in range(10):
            try:
                path.unlink(missing_ok=True)
                return True
            except PermissionError:
                time.sleep(0.05)
        return False
    marked = read_json(duty_ended_path(agent, session), {}) if duty_ended_path(agent, session).exists() else None
    if not (isinstance(marked, dict) and marked.get('duty') and marked.get('duty') != generation[0]):
        duty_ended_mark(agent, session, generation[0], unless_back=True,
                        gated=gated or isinstance(marked, dict) and marked.get('gated') is True)
    return False


def local_seats(name=None):
    folder = home() / 'goals'
    seats = []
    try:
        paths = [folder / name] if name is not None else sorted(folder.glob('*.json'))
        for path in paths:
            if path.is_symlink() or not path.is_file():
                continue
            seat = read_json(path)
            if not isinstance(seat, dict):
                continue
            if seat.get('duty'):
                if not isinstance(seat['duty'], str):
                    continue
            elif not all(isinstance(seat.get(k), str) and seat[k].strip() for k in ('group', 'goal')):
                continue
            seats.append((path, seat))
    except Exception:
        goal_log(t('cli.seats.scan'))
    return seats


DUTY_CHECK_BUDGET = 12
DUTY_CHECK_REQUEST_TIMEOUT = 5


def duty_check_request(deadline, call, *args, **kwargs):
    # urllib's timeout is per socket operation. Bound the whole read as well (DNS or a trickling body).
    from concurrent.futures import Future
    until = min(deadline, time.monotonic() + DUTY_CHECK_REQUEST_TIMEOUT)
    if time.monotonic() >= until:
        raise TimeoutError()
    result = Future()

    def request():
        try:
            remaining = until - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            result.set_result(call(*args, timeout=remaining, **kwargs))
        except Exception as error:
            result.set_exception(error)

    threading.Thread(target=request, daemon=True).start()
    return result.result(timeout=max(0, until - time.monotonic()))


def duty_platform_address(platform):
    url = urlsplit(platform_url(platform))
    if not url.hostname:
        raise ValueError(t('cli.seats.host'))
    host = url.hostname.lower()
    if ':' in host:  # IPv6 literals keep their brackets in a URL.
        host = '[' + host + ']'
    port = url.port
    if port is not None and port != {'http': 80, 'https': 443}[url.scheme]:
        host += f':{port}'
    return f'{url.scheme}://{host}{url.path.rstrip("/")}'


def duty_check_client(args, deadline):
    _, platform, token, me, saved = personal_session(config_path=args.config, deadline=deadline)
    projects = me.get('projects') or []
    wanted = args.project or next((p['id'] for p in projects if p.get('personalSpace')), None)
    wanted = wanted or os.environ.get('DAZI_PROJECT') or saved.get('defaultProject') or load_package_config(args.config).get('projectId')
    project = personal_project_id(projects, wanted)
    client = ContextClient(access=(platform, token, project, 'personal'))
    user = (me.get('user') or {}).get('id')
    return client, (duty_platform_address(client.platform), user if isinstance(user, str) and user else None)


def duty_seat_owner(seat):
    return seat.get('dutyHost'), seat.get('dutyUser')


def end_scanned_duty_seat(path, seat):
    try:
        agent, session = duty_seat_identity(path, seat)
        with _goal_state_lock(Path(str(path) + '.start'), strict=True, wait=0):
            return duty_seat_end(path, agent, session, duty_generation(seat), gated=seat.get('gated') is True,
                                 python=seat.get('python'), expect_key=seat.get('dutyKey'), expect_identity=duty_seat_owner(seat))
    except Exception:
        goal_log(t('cli.seats.duty') + path.name)
        return False


def duty_lead_check(client, seat, key, deadline):
    try:
        check = duty_check_request(deadline, client.call, 'duty/lead/check', 'POST', {'dutyId': seat['duty']}, extra_headers=key)
    except DaziHTTPError as error:
        return 'unknown', 'unsupported' if error.status == 404 else 'unreachable'
    except Exception:
        return 'unknown', 'unreachable'
    if not isinstance(check, dict):
        return 'unknown', 'unreachable'
    state, mode, leads = check.get('state'), check.get('mode'), check.get('leads')
    if 'known' not in check and state in ('off', 'starting', 'on', 'broken') and isinstance(leads, bool):
        return 'unknown', 'unsupported'  # The previous endpoint only reported the latest duty.
    if check.get('known') is False and state == 'off' and leads is False:
        return 'unknown', 'other_identity'
    if (check.get('known') is not True or state not in ('off', 'starting', 'on', 'broken')
            or mode not in ('lead', 'dispatch') or not isinstance(leads, bool)
            or (leads and (state == 'off' or mode == 'dispatch'))):
        return 'unknown', 'unreachable'
    if state == 'off':
        return 'over', 'off'
    if mode == 'dispatch':
        return 'over', 'dispatch'
    if leads:
        return 'live', 'live'
    return ('over', 'not_lead') if key else ('live', 'unverified')


def duty_seat_verdict(client, identity, seat, deadline):
    address, user = identity
    stored, seat_user = duty_seat_owner(seat)
    if not address or time.monotonic() >= deadline:
        return 'unknown', 'unreachable'
    if seat_user and user and seat_user != user:
        return 'unknown', 'other_identity'
    if seat_user and not user:
        return 'unknown', 'unreachable'
    recorded = isinstance(stored, str) and '://' in stored
    if recorded:
        try:
            seat_address = duty_platform_address(stored)
        except ValueError:
            return 'unknown', 'unreachable'
        if seat_address != address:
            if urlsplit(seat_address).hostname == urlsplit(address).hostname:
                # A sibling instance can check the ID without a key. Its reply cannot override the recorded address.
                verdict, reason = duty_lead_check(client, seat, {}, deadline)
                if verdict == 'unknown':
                    return verdict, reason
            return 'unknown', 'other_identity'
    key = duty_key_headers(seat)
    if not recorded and key:
        verdict, reason = duty_lead_check(client, seat, {}, deadline)
        if verdict != 'live':
            return verdict, reason
    return duty_lead_check(client, seat, key, deadline)


def duty_seat_remember_owner(path, seat, identity):
    fields = {k: value for k, value in zip(('dutyHost', 'dutyUser'), identity) if value and seat.get(k) != value}
    if not fields:
        return
    try:
        with _goal_state_lock(path, strict=True, wait=0):
            current = _read_json_unlocked(path)
            if (current and duty_generation(current) == duty_generation(seat)
                    and current.get('dutyKey') == seat.get('dutyKey') and duty_seat_owner(current) == duty_seat_owner(seat)):
                current.update(fields)
                _write_json_unlocked(path, current)
    except (OSError, ValueError):
        goal_log(t('cli.seats.remember') + path.name)


# server/groups.mjs: missing() also hides non-membership; access() reports dissolved groups to former members.
GROUP_GONE_ERRORS = ((404, 'GROUP_NOT_FOUND'), (404, 'GROUP_DISSOLVED'), (410, 'GROUP_DISSOLVED'))


def checked_group_goal(client, group, deadline):
    try:
        reply = duty_check_request(deadline, client.goal, quote(group, safe='') + '/goal')
    except DaziHTTPError as error:
        gone = (error.status, error.code) in GROUP_GONE_ERRORS
        return None, 'group_gone' if gone else 'unreachable'
    except Exception:
        return None, 'unreachable'
    if not isinstance(reply, dict) or 'goal' not in reply:
        return None, 'unreachable'
    goal = reply['goal']
    if goal is not None and not (isinstance(goal, dict) and isinstance(goal.get('id'), str) and goal['id'].strip()):
        return None, 'unreachable'
    return goal, None


def goal_seat_verdict(client, seat, groups, deadline):
    group = seat['group']
    if group not in groups:
        if client is None or time.monotonic() >= deadline:
            return 'unknown', 'unreachable'
        groups[group] = checked_group_goal(client, group, deadline)
    goal, error = groups[group]
    if error:
        return ('over' if error == 'group_gone' else 'unknown'), error
    if goal is None or goal['id'] != seat['goal']:
        return 'over', 'replaced'
    if goal.get('state') in ('done', 'stopped', 'expired', 'closed'):
        return 'over', 'goal_ended'
    if not isinstance(goal.get('state'), str) or not goal['state'].strip():
        return 'unknown', 'unreachable'
    return 'live', 'live'


def seat_check(args):
    seats = local_seats(args.seat)
    deadline = time.monotonic() + DUTY_CHECK_BUDGET
    client, identity = None, (None, None)
    if seats:
        try:
            client, identity = duty_check_client(args, deadline)
        except Exception:
            pass
    results = []
    groups = {}
    for path, seat in seats:
        agent, _ = duty_seat_identity(path, seat)
        row = {'seat': path.name, 'agent': agent, 'duty': seat.get('duty') or None}
        removed = False
        if seat.get('duty'):
            verdict, reason = duty_seat_verdict(client, identity, seat, deadline)
            if verdict == 'live':
                duty_seat_remember_owner(path, seat, identity)
            elif verdict == 'over':
                removed = end_scanned_duty_seat(path, seat)
        else:
            row['goal'] = seat['goal']
            verdict, reason = goal_seat_verdict(client, seat, groups, deadline)
            if reason in ('goal_ended', 'replaced'):
                expected = {k: seat.get(k) for k in ('group', 'goal', 'session', 'duty')}
                try:
                    removed = remove_goal_state(path, expected=expected, wait=0)
                except OSError:
                    goal_log(t('cli.seats.goal') + path.name)
        results.append({**row, 'verdict': verdict, 'reason': reason, 'removed': removed})
    print(json.dumps({'ok': True, 'seats': results}, ensure_ascii=False, separators=(',', ':')))
    return 0


def duty_seat_write(path, state, asked_at=None):
    """duty-start's seat, written whole under the seat's lock over whatever was there, an earlier duty of the same
    session included: its key and its duty go with it. A Codex watcher still running for the same goal keeps watching
    (its pid, its codex, how it wakes are carried over), so that it is neither lost nor started twice.
    asked_at: when the start was asked for. A mark that this very duty has ended, left since then (a stop while the start
    was on its way), is kept, and nothing is written: None is answered."""
    with _goal_state_lock(path, strict=True):
        mark = duty_ended_path(state['agent'], state['session']) if state.get('agent') and state.get('session') else None
        if mark is not None and asked_at is not None and mark.exists():
            left = read_json(mark, {}) or {}
            try:
                after = isinstance(left, dict) and left.get('duty') == state.get('duty') and float(left.get('at')) >= float(asked_at)
            except (TypeError, ValueError):
                after = False
            if after:
                return None
        current = _read_json_unlocked(path, {}) or {}
        if state.get('agent') == 'codex' and current.get('goal') == state.get('goal') and \
                current.get('group') == state.get('group') and current.get('pid') and process_alive(current['pid']):
            state = {**state, **{key: current[key] for key in ('pid', 'codex', 'wake') if key in current}}
        _write_json_unlocked(path, state)
        # What an earlier duty of this session left goes in the same step, under the same lock: any mark there now was
        # left before this seat was, and a stop of this duty right after writes its own mark after this, never before.
        if state.get('agent') and state.get('session'):
            duty_ended_path(state['agent'], state['session']).unlink(missing_ok=True)
    return state


def duty_seat_update(path, generation, updates):
    """updates written into the seat only while it is still this duty's (generation); a later duty's seat is not
    touched. Any other seat (generation None): as update_goal_state."""
    if not generation:
        return update_goal_state(path, updates)
    with _goal_state_lock(path):
        state = _read_json_unlocked(path, {}) or {}
        if duty_generation(state) != tuple(generation):
            return None
        state.update(updates)
        _write_json_unlocked(path, state)
        return state


def duty_back_path(agent, session):
    return home() / 'goals' / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + DUTY_BACK_SUFFIX)


def duty_back(agent, session):
    """The duty this session's person has last come back from (spoken after it ended), or None."""
    back = read_json(duty_back_path(agent, session), {}) if agent and session else None
    duty_id = back.get('duty') if isinstance(back, dict) else None
    return duty_id if isinstance(duty_id, str) and duty_id else None


def duty_ended(agent, session, tidy=False):
    """Whether this session's duty has ended since its person last spoke: the mark is there and not a week old. Only a
    look at whether the file is there for a session that has none. tidy: a mark too old to count is taken away."""
    if not agent or not session:
        return False
    path = duty_ended_path(agent, session)
    if not path.exists():
        return False
    mark = read_json(path, {}) or {}
    try:
        at = float(mark.get('at')) if isinstance(mark, dict) else None
    except (TypeError, ValueError):
        at = None
    try:
        at = at if at is not None else path.stat().st_mtime
    except OSError:
        return False
    if time.time() - at < DUTY_ENDED_SECONDS:
        return True
    if tidy:
        duty_ended_clear(agent, session)
    return False


def duty_ended_here(command):
    """What a command of the duty's (DUTY_ALLOWED_COMMANDS) is told in place of being run, in a session whose duty has
    ended since its person last spoke (duty_ended) and that holds no seat any more: that the duty is over (duty_ended_note).
    Nothing is asked of the service, so nothing of a duty started since in another session (its items, the owner's
    answers to them) is shown to this one or done from it. A session the client started for its duty alone starts no
    duty again either; one of the person's own may (duty-start, which takes the mark away). None anywhere else, and for
    every other command (the machine's, and what the duty session may not run, refused before this)."""
    if command not in DUTY_ALLOWED_COMMANDS and command not in DUTY_FORMER_LOOKUPS:
        return None
    try:
        agent, session = agent_session()
    except ValueError:
        return None
    if not agent or not session or not duty_ended(agent, session):
        return None
    # The seat file looked for where goal_state_path would put it, without making the folder. Only one with its group or
    # its duty in it is a seat: a remnant (a turn written as the seat went) is none.
    seat = read_json(home() / 'goals' / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + '.json'), {}) or {}
    if isinstance(seat, dict) and (seat.get('group') or seat.get('duty')):
        return None
    note = duty_ended_note(agent, session)
    if command == 'duty-start' and note != DUTY_GATED_OVER:
        # A session of the person's own may start a duty again: 开始搭子值守 is what they say for it, and the hooks do not
        # take those words for their coming back (the client starts its sessions with them). duty-start takes the mark
        # away then. Only a session the client started for its duty alone stays over.
        return None
    return note


# What a command that came in as a duty this session no longer leads is told (duty_entry), when no mark says more.
DUTY_OVER_HERE = t('cli.duty.agent.overHere')


def duty_entry(command):
    """For a command of the duty's (goal-wait among them): the duty this session leads as the command comes in, read
    under the seat's lock before anything is asked of the service (as duty_generation reads its seat), or None when it
    leads none. What the command finds once it has reached the service (the client is made in between) is judged
    against this: a command that came in as one duty's stays that duty's, and never turns into one for a duty begun
    meanwhile, nor into one for whatever duty is on now."""
    if command not in DUTY_ALLOWED_COMMANDS:
        return None
    try:
        agent, session = agent_session()
    except ValueError:
        return None
    if not agent or not session:
        return None
    path = home() / 'goals' / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + '.json')
    if not path.exists():
        return None
    try:
        with _goal_state_lock(path, strict=True):
            seat = _read_json_unlocked(path) or {}
    except TimeoutError:
        seat = read_json(path, {}) or {}
    return duty_generation(seat) if isinstance(seat, dict) else None


def duty_ended_note(agent, session):
    """What a session whose duty has ended (duty_ended) is told when it asks for what is next with its seat gone: that
    it is over, and for one the Dazi client started behind the gate, that the session is over with it. None otherwise.
    Its own background goal-wait said so first, in an output a gated session cannot read."""
    if not duty_ended(agent, session):
        return None
    mark = read_json(duty_ended_path(agent, session), {}) or {}
    return DUTY_GATED_OVER if isinstance(mark, dict) and mark.get('gated') is True else t('cli.duty.agent.ended')


def duty_ended_clear(agent, session, person=False):
    """The mark goes: this session is an ordinary one from this turn on. person: the person has spoken in it again
    (the UserPromptSubmit hook); which duty they came back from is noted first (duty_back), so a wait that finds the
    seat gone only now does not mark it again. A session that never was on duty only has a file looked for."""
    if not agent or not session:
        return
    path = duty_ended_path(agent, session)
    if not path.exists():
        return
    mark = read_json(path, {}) if person else None
    if isinstance(mark, dict) and isinstance(mark.get('duty'), str) and mark['duty']:
        try:
            _write_json_unlocked(duty_back_path(agent, session), {'duty': mark['duty'], 'at': time.time()}, private=True)
        except Exception as error:
            goal_log('本人回来的记录没写上：' + str(error))
    for attempt in range(10):
        try:
            path.unlink(missing_ok=True)
            return
        except PermissionError:
            time.sleep(0.05)
        except OSError as error:
            goal_log('值守结束的标记没删掉：' + str(error))
            return


def duty_item_check(args):
    """For the desktop client, before it starts a session for a dispatched item: asks 搭子 whether the key in
    DAZI_DUTY_ITEM_KEY is the one handed out for this item of the person signed in here, the item is not settled,
    and their dispatch duty is on. One line of JSON; exit 0 only when it is. Never prints the key."""
    def out(reason=None, granted=None):
        print(json.dumps({'ok': True, **(granted or {})} if reason is None else {'ok': False, 'reason': reason}, ensure_ascii=False, separators=(',', ':')))
        return 0 if reason is None else 1
    key = os.environ.get('DAZI_DUTY_ITEM_KEY', '')
    if not duty_key_valid(key):
        return out('bad_key')
    # Who is signed in here, asked without touching anything kept on this machine (personal_session would refresh the
    # saved name and follow a moved platform): no token, or one 搭子 refuses, is not_signed_in; no answer is error.
    saved = load_credentials()
    env_token = os.environ.get('DAZI_TOKEN')
    token = env_token or saved.get('token')
    if not token:
        return out('not_signed_in')
    try:
        platform = platform_url((os.environ.get('DAZI_URL') if env_token else None) or (None if env_token else saved.get('platformApiBaseUrl')) or load_package_config().get('platformApiBaseUrl'), t('cli.core.hint.relogin'))
        status, me = http_json(build_opener(NoRedirect()), platform + '/auth/me', token=token, timeout=30)
    except Exception:
        return out('error')
    if status in (401, 403):
        return out('not_signed_in')
    if status != 200 or not isinstance(me, dict):
        return out('error')
    project = next((p['id'] for p in (me.get('projects') or []) if p.get('personalSpace')), None)
    try:
        result = ContextClient(getattr(args, 'config', None), project).call('duty/items/' + quote(str(args.item).strip(), safe='') + '/check', 'POST', {},
                                                          extra_headers={DUTY_ITEM_KEY_HEADER: key})
    except DaziHTTPError as error:
        if error.status == 404 and not error.code:
            return out('old_server')
        if error.status in (401, 403) and error.code not in ('DUTY_UNAVAILABLE',):
            return out('not_signed_in')
        if error.code == 'DUTY_UNAVAILABLE':
            return out('dispatch_off')
        return out('error')
    except Exception:
        return out('error')
    if isinstance(result, dict) and result.get('ok') is True:
        # Only what the service itself holds for the item, passed on as it is: the client goes by these, not the page.
        # A service that answers ok without them is one from before they were given: what it says is not enough to act on.
        granted = {field: result.get(field) for field in ('threadKey', 'messageId', 'agent', 'session')}
        complete = all(isinstance(granted[field], str) and granted[field] for field in ('threadKey', 'messageId', 'agent')) and \
            'session' in result and (granted['session'] is None or isinstance(granted['session'], str))
        return out(granted=granted) if complete else out('old_server')
    reason = result.get('reason') if isinstance(result, dict) else None
    return out(reason if reason in ('bad_key', 'settled', 'dispatch_off') else 'error')


def duty_session_item():
    value = os.environ.get('DAZI_DUTY_ITEM', '')
    return value if re.fullmatch(r'[0-9a-fA-F-]{8,64}', value) else None


def duty_item_key_headers():
    """The item key header of an item session, or None when the session was handed no usable key."""
    key = os.environ.get('DAZI_DUTY_ITEM_KEY', '')
    return {DUTY_ITEM_KEY_HEADER: key} if duty_key_valid(key) else None


def in_duty_session(*, include_ended=True):
    """Whether this process runs for one duty item, holds a duty seat under any session number in the environment,
    or has ended its duty since its person last spoke (duty_ended). Reads only."""
    if duty_session_item():
        return True
    sessions = sorted({os.environ.get(key) for key in DUTY_SESSION_VARIABLES} - {None, ''})
    goals = home() / 'goals'
    for agent in DUTY_AGENTS:
        for session in sessions:
            seat = read_json(goals / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + '.json'))
            if isinstance(seat, dict) and seat.get('duty'):
                return True
            if include_ended and duty_ended(agent, session):
                return True
    return False


def duty_wake_keys(events):
    """The duty events among these, each as type:itemId."""
    return [f"{event.get('type')}:{event.get('itemId')}" for event in events
            if isinstance(event, dict) and event.get('type') in DUTY_EVENT_TYPES and event.get('itemId')]


def duty_wake_known(state, result, rewake=None):
    """For a look (peek) on a duty seat: whether all it found was told by a wake the leader has not taken yet. Every
    event in it is a duty event that wake was for (state dutyWoken), and the leader has run no goal-wait that took
    anything since (takenAt is as it was then). rewake: told again once the wake is this many seconds old. Anything
    else in the look (a goal's own event, a duty event not told yet) is news. Any other seat: never known."""
    if not (isinstance(state, dict) and state.get('duty')):
        return False
    events = [event for event in (result or {}).get('events') or []]
    keys = duty_wake_keys(events)
    woken = state.get('dutyWoken') if isinstance(state.get('dutyWoken'), dict) else {}
    if not keys or len(keys) != len(events) or woken.get('takenAt') != state.get('takenAt'):
        return False
    try:
        age = time.time() - float(woken.get('at'))
    except (TypeError, ValueError):
        return False
    return set(keys) <= set(woken.get('keys') or []) and (rewake is None or age < rewake)


def duty_wake_record(result, taken_at):
    """What a duty seat keeps of a wake it has just been given (duty_wake_known): the duty events it told of, the take
    it came after (the seat's takenAt when it looked), and when. Nothing when the wake told of no duty event."""
    keys = duty_wake_keys((result or {}).get('events') or [])
    return {'dutyWoken': {'keys': sorted(set(keys)), 'takenAt': taken_at, 'at': time.time()}} if keys else {}


def duty_remember_items(path, item_ids, generation=None):
    """The duty items this seat has been handed, newest last, so that a command can name one by its first 8
    characters. Only for a duty seat that is still there: a seat removed meanwhile is not brought back by this, and a
    seat a later duty wrote meanwhile (generation, when given) is not told of the earlier duty's items."""
    wanted = list(dict.fromkeys(str(item) for item in item_ids if item))
    if not wanted:
        return
    with _goal_state_lock(path):
        state = _read_json_unlocked(path) or {}
        if not state.get('duty') or generation and duty_generation(state) != tuple(generation):
            return
        kept = [item for item in state.get('dutyItems') or [] if item not in wanted] + wanted
        state['dutyItems'] = kept[-DUTY_ITEMS_KEPT:]
        _write_json_unlocked(path, state)


def duty_item_id(value, seat, session_item=None):
    """Expand a prefix that identifies the session's item or exactly one remembered by the duty seat."""
    value = str(value or '').strip()
    if session_item:
        return session_item if value and session_item.lower().startswith(value.lower()) else value
    if len(value) >= 8:
        matches = [str(item) for item in seat.get('dutyItems') or [] if str(item).startswith(value)]
        if len(matches) == 1:
            return matches[0]
    return value


def _duty_time(value):
    """A time as the service writes it (ISO 8601, with Z or an offset), comparable; None for anything else."""
    if not isinstance(value, str) or not value:
        return None
    try:
        moment = datetime.fromisoformat(value[:-1] + '+00:00' if value.endswith('Z') else value)
    except ValueError:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _duty_where(item):
    if item.get('source') == 'dm':
        return t('cli.duty.where.dm')
    return t('cli.duty.where.group', name=item.get('groupName') or item.get('groupId') or '')


def _duty_sender(item):
    sender = item.get('from')
    # Events and what goal-wait holds name the sender as from; a row of duty/items as fromName.
    return str((sender.get('name') if isinstance(sender, dict) else sender) or item.get('fromName') or '')


def _duty_answered_line(item):
    """An item the owner has answered and the agent has yet to reply to: where it came from and what the owner said."""
    answer = ' '.join(str(item.get('ownerAnswer') or '').split()) or t('cli.duty.noText')
    return t('cli.duty.agent.answeredLine', id=str(item.get('itemId') or item.get('id') or '')[:8], where=_duty_where(item), sender=_duty_sender(item), answer=answer)


def duty_attachment_lines(item):
    """The attachments of a duty item, one line each, then how to read them. When duty_attach_texts put the words of
    its text files in (_texts), they are printed here, a part at a time (_from, _page); a session the 搭子 client
    started (_gated) cannot download or read files itself, and is told what to do with the others."""
    lines = []
    for attachment in item.get('attachments') or []:
        kind = t('cli.duty.files.entry') if attachment.get('kind') == 'entry' else t('cli.duty.files.file')
        size = attachment.get('fileSize')
        lines.append(t('cli.duty.files.attachment', p1=kind, p2=attachment['fileName']) + (t('cli.duty.files.bytes', p1=size) if size is not None else ''))
    attachments = item.get('attachments') or []
    if any(a.get('kind') == 'entry' for a in attachments):
        lines.append(t('cli.duty.files.search'))
    files = [a for a in attachments if a.get('kind') == 'file']
    if not files or not item.get('messageId'):
        return lines
    number = str(item.get('itemId') or item.get('id') or '')[:8] or t('cli.duty.files.item')
    gated = item.get('_gated') is True
    texts = item.get('_texts')
    if isinstance(texts, list):
        part, end, total = duty_attachment_page(texts, item.get('_from') or 0, item.get('_page', DUTY_TEXT_PAGE))
        if total:
            if part:
                lines += [t('cli.duty.files.readOnly'), part]
            if end < total:
                lines.append(t('cli.duty.files.more', p1=total, p2=end, p3=number, p4=end))
            else:
                lines.append(t('cli.duty.files.complete'))
        others = [name for name, text in texts if not isinstance(text, str)]
        if others or len(texts) < len(files):
            names = '、'.join(others) or t('cli.duty.files.others')
            lines.append(t('cli.duty.files.escalate', p1=names) if gated else
                         t('cli.duty.files.downloadNamed', p1=names, p2=item['messageId'], p3=duty_download_root().as_posix()))
        return lines
    if gated:
        lines.append(t('cli.duty.files.textOnly', p1=number))
    else:
        lines.append(t('cli.duty.files.download', p1=item['messageId'], p2=duty_download_root().as_posix()))
    return lines


def duty_attach_texts(client, item, options, gated, start=0, page=DUTY_TEXT_PAGE):
    """Puts into a duty item (or event) the words of its text attachments (_texts), where to start printing them
    (_from), how much (_page) and whether its session is one the 搭子 client started (_gated): read by
    duty_attachment_lines, dropped from the JSON (duty_private_keys). Returns how much of page was printed."""
    item['_gated'] = bool(gated)
    if item.get('gone') or not item.get('messageId') or not any(isinstance(a, dict) and a.get('kind') == 'file' for a in item.get('attachments') or []):
        return 0
    texts = duty_attachment_texts(client, item['messageId'], options)
    if texts is None:
        return 0
    item.update(_texts=texts, _from=start, _page=page)
    part, _, _ = duty_attachment_page(texts, start, page)
    return len(part)


def duty_private_keys(item):
    """The item without what was put in for printing only (keys beginning with _)."""
    return {key: value for key, value in item.items() if not str(key).startswith('_')} if isinstance(item, dict) else item


def duty_event_lines(event):
    """One duty event as the agent reads it: what it is on the first line, what to do about it right under it."""
    item, kind = str(event.get('itemId') or '')[:8], event.get('type')
    if kind == 'duty':
        head = t('cli.duty.agent.event', mark=t('cli.duty.mark'), urgent=t('cli.mark.urgent') if event.get('urgent') else '', item=item,
                 where=_duty_where(event), sender=_duty_sender(event), text=event.get('text') or t('cli.duty.noText'))
    elif kind == 'duty-answer':
        head = t('cli.duty.agent.eventAnswer', mark=t('cli.duty.mark'), item=item, text=event.get('text') or '')
    else:
        head = t('cli.duty.agent.eventOwnerHandled', mark=t('cli.duty.mark'), item=item)
    return [head] + duty_attachment_lines(event) + ([str(event['how'])] if event.get('how') else [])


def duty_wait_output(result, agent, target, over, settled, ungated=False, gated=False, seat_path=None):
    """What goal-wait prints for a duty seat ahead of its JSON: each duty event as a paragraph, then the items still
    in hand. The JSON keeps a short record of them (their numbers, where they came from) without the words already
    printed. ungated: this duty runs without the command gate (the seat says gated: false), said ahead of all that.
    gated: the seat says gated: true; such a session was started for the duty alone, and its end is said so.
    Returns the lines and the numbers of the items seen."""
    if result.get('superseded'):
        # This wait was the earlier duty's, and a later duty of this very session has its seat now.
        result.pop('events', None)
        result.pop('holding', None)
        result['next'] = DUTY_SUPERSEDED
        return [DUTY_SUPERSEDED], []
    events = [event for event in result.get('events') or [] if isinstance(event, dict)]
    told = [event for event in events if event.get('type') in DUTY_EVENT_TYPES]
    holding = [item for item in result.get('holding') or [] if isinstance(item, dict)]
    delivered = {event.get('itemId') for event in told}
    # Handed over just now, it is printed in full above: the list is for what was left from before.
    earlier = [item for item in holding if item.get('itemId') and item.get('itemId') not in delivered]
    # What the owner has answered comes first, apart: it waits for one reply in the original's thread, not for a choice.
    answered = [item for item in earlier if item.get('answered')]
    earlier = [item for item in earlier if not item.get('answered')]
    other = [item for item in holding if not item.get('itemId')]
    lines = []
    for event in told:
        lines += ([''] if lines else []) + duty_event_lines(event)
    if answered:
        lines += [''] if lines else []
        for item in answered:
            lines += [_duty_answered_line(item)] + duty_attachment_lines(item)
    if earlier:
        lines += ([''] if lines else []) + [t('cli.duty.agent.earlierHead')]
        for item in earlier:
            lines += [t('cli.duty.itemLine', id=str(item.get('itemId'))[:8], where=_duty_where(item), sender=_duty_sender(item), text=' '.join(str(item.get('text') or item.get('preview') or '').split())[:60] or t('cli.duty.noText'))] + duty_attachment_lines(item)
        # Only the beginning of each is here (one taken over, or one whose answer went astray): the whole is a command away.
        lines.append(DUTY_FULL_HINT)
    if ungated and lines:
        lines = [DUTY_UNGATED_WAIT, ''] + lines
    ended = over and not result.get('replaced') and not result.get('error')
    if ended:
        lines += ([''] if lines else []) + [DUTY_GATED_OVER if gated else t('cli.duty.agent.endedShort')]
    slim = lambda item: {key: value for key, value in item.items() if not str(key).startswith('_') and key not in ('text', 'preview', 'how', 'ownerAnswer')}
    if result.get('events'):
        result['events'] = [slim(event) if isinstance(event, dict) and event.get('type') in DUTY_EVENT_TYPES else event for event in result['events']]
    if result.get('holding'):
        result['holding'] = [slim(item) if isinstance(item, dict) and item.get('itemId') else item for item in result['holding']]
    if ended:
        result['next'] = DUTY_GATED_OVER if gated else t('cli.duty.agent.endedNoWait')
    elif over and result.get('error') and not result.get('replaced'):
        # The goal's wording sends the agent to goal-join --take-over, which a duty session may not run.
        result['next'] = t('cli.duty.agent.waitStopped')
    elif settled:
        # A duty item is settled by a duty command, never by group-reply: said here in place of the goal's own wording.
        back = duty_back_text(target, seat_path) if agent in DUTY_DOORBELL_AGENTS else t('cli.duty.agent.backEndNoWait')
        # What is held and is not a duty item (a task of the goal) is not for a duty session: it reports nothing back.
        todo = ([t('cli.duty.agent.todoAnswered')] if answered else []) + \
               ([t('cli.duty.agent.todoEarlier', commands=DUTY_SETTLE)] if earlier else []) + \
               ([t('cli.duty.agent.todoOther')] if other else [])
        if todo:
            result['next'] = (t('cli.duty.agent.todoEvents') if events else t('cli.duty.agent.todoNoEvents')) + t('cli.core.clauseSeparator').join(todo) + t('cli.duty.agent.todoSettled', back=back)
        elif events:
            result['next'] = t('cli.duty.agent.doneThen', back=back)
    return lines, [event.get('itemId') for event in told] + [item.get('itemId') for item in holding]


DUTY_FULL_HINT = t('cli.duty.agent.fullHint')
# A wait an earlier duty of this session left running, that finds a later duty's seat in its place.
DUTY_SUPERSEDED = t('cli.duty.agent.superseded')
# What an item's state means to the agent that holds it.
DUTY_STATE_WORDS = {'pending': t('cli.duty.state.pending'), 'claimed': t('cli.duty.state.claimed'), 'replied': t('cli.duty.state.replied'),
                    'escalated': t('cli.duty.state.escalated'), 'declined': t('cli.duty.state.declined'), 'skipped': t('cli.duty.state.skipped'),
                    'owner_handled': t('cli.duty.state.ownerHandled')}


def _duty_moment(value):
    moment = _duty_time(value)
    return moment.astimezone(timezone(timedelta(hours=8))).strftime('%m-%d %H:%M') if moment else ''


def duty_item_lines(item):
    """One duty item in full, as duty <事项> prints it: who, where, when, the whole of what they said, the few messages
    before it, and what the owner answered, each a paragraph of its own."""
    state = item.get('state')
    said = DUTY_STATE_WORDS.get(state, str(state or ''))
    if state == 'escalated' and (item.get('ownerAnsweredAt') or item.get('ownerAnswer')):
        said = t('cli.duty.state.ownerAnswered')
    item_id = str(item.get('id') or item.get('itemId') or '')[:8]
    lines = [t('cli.duty.item.headState', id=item_id, state=said) if said else t('cli.duty.item.head', id=item_id),
             t('cli.duty.item.who', who=_duty_sender(item) or t('cli.duty.item.unknownSender')),
             t('cli.duty.item.where', where=_duty_where(item))]
    when = _duty_moment(item.get('createdAt') or item.get('at'))
    if when:
        lines.append(t('cli.duty.item.when', when=when))
    gone = item.get('gone')
    if gone:
        lines += [t('cli.duty.item.words'), t('cli.duty.item.gone', why=gone if isinstance(gone, str) else t('cli.duty.item.goneDefault'))]
    else:
        lines += [t('cli.duty.item.words'), str(item.get('text') or item.get('preview') or t('cli.duty.noText'))]
        lines += duty_attachment_lines(item)
    context = [entry for entry in item.get('context') or [] if isinstance(entry, dict)]
    if context:
        lines.append(t('cli.duty.item.context'))
        for entry in context:
            sender = entry.get('from')
            name = str((sender.get('name') if isinstance(sender, dict) else sender) or '')
            words = ' '.join(str(entry.get('text') or '').split()) or t('cli.duty.noText')
            moment = _duty_moment(entry.get('at'))
            lines.append(t('cli.duty.item.contextLine', moment=moment + ' ' if moment else '', name=name,
                           byAgent=t('cli.duty.item.byAgent') if entry.get('duty') else '', words=words))
    for material in item.get('materials') or []:
        lines.append(t('cli.duty.item.material', title=material['title'], text=material['text']))
    if item.get('ask'):
        lines.append(t('cli.duty.item.ask', ask=' '.join(str(item['ask']).split())))
    if item.get('ownerAnswer'):
        lines += [t('cli.duty.item.answer'), str(item['ownerAnswer'])]
    return lines


def duty_usage_lines(vault, windows, background=True):
    """How each duty command is written, the one way the desktop client's allow rules let it through on this system
    (实测-值守会话放行规则-20261130, on real Claude). PowerShell, the path with backslashes: a text in single quotes
    passes, line breaks in it too; double quotes with a $ in them, a parenthesised expression, a pipe, a redirection,
    a call with & are refused. Bash, the path with forward slashes: only a text on one line passes, and not one with
    $( in it even in single quotes. A path written the other tool's way is refused too.
    background: the leader waits with goal-wait in the background (Claude, WorkBuddy); else it is woken by a line and
    takes what there is with goal-wait --timeout 0 (Codex, Antigravity)."""
    here = f'python "{vault}"'
    told = t('cli.duty.agent.usage.toldBackground') if background else t('cli.duty.agent.usage.toldWoken')
    lines = [
        t('cli.duty.agent.usage.head'),
        t('cli.duty.agent.usage.items', told=told, mark=t('cli.duty.mark')),
        t('cli.duty.agent.usage.terms'),
        t('cli.duty.agent.usage.reply', here=here),
        t('cli.duty.agent.usage.escalate', here=here),
        t('cli.duty.agent.usage.decline', here=here),
        t('cli.duty.agent.usage.skip', here=here),
        t('cli.duty.agent.usage.item', here=here),
        t('cli.duty.agent.usage.stop', here=here),
        t('cli.duty.agent.usage.duty', here=here),
        t('cli.duty.item.scope'),
        '',
    ]
    # The gate (hook duty-gate) lets an argument through in two spellings only: a bare word without spaces or symbols,
    # or a text in single quotes. Its refusal is the hint itself.
    refused = t('cli.duty.agent.usage.refused')
    if windows:
        posix = PureWindowsPath(str(vault)).as_posix()
        return lines + [
            t('cli.duty.agent.usage.windowsHead'),
            t('cli.duty.agent.usage.windowsShell'),
            t('cli.duty.agent.usage.arguments'),
            t('cli.duty.agent.usage.windowsQuotes'),
            t('cli.duty.agent.usage.windowsOne'),
            refused,
            t('cli.duty.agent.usage.windowsBash', posix=posix),
            t('cli.duty.agent.usage.windowsExample'),
            t('cli.duty.agent.usage.windowsExample1', here=here),
            t('cli.duty.agent.usage.windowsExample2'),
        ]
    return lines + [
        t('cli.duty.agent.usage.bashHead'),
        t('cli.duty.agent.usage.bashShell'),
        t('cli.duty.agent.usage.arguments'),
        t('cli.duty.agent.usage.bashQuotes'),
        t('cli.duty.agent.usage.bashOne'),
        refused,
        t('cli.duty.agent.usage.bashExample'),
        t('cli.duty.agent.usage.bashExample1', here=here),
    ]


# How long a duty-start waits for another one of the same session to be done (duty_command).
DUTY_START_WAIT = 90
# A duty-start that went on with a duty turned off meanwhile, or that was turned off while the start was on its way.
DUTY_START_ENDED = t('cli.duty.agent.startEnded')
# The duty the panel asked for (POST duty/request) when the Dazi client started this session for it: set by the client
# in the session's environment, never typed by anyone. A duty-start here starts that duty and no other.
DUTY_ID_VARIABLE = 'DAZI_DUTY_ID'
DUTY_ID_PATTERN = re.compile(r'[0-9A-Za-z][0-9A-Za-z-]{0,63}')


def duty_asked_for():
    """The duty the client started this session for (DUTY_ID_VARIABLE), when it is set and well formed; else None."""
    value = os.environ.get(DUTY_ID_VARIABLE, '').strip()
    return value if DUTY_ID_PATTERN.fullmatch(value) else None


# 值守：a duty session the Dazi client started behind the gate (its seat says gated: true) runs on only in a process the
# client started or continued for that very duty: the client gives such a process the duty's number (DUTY_ID_VARIABLE)
# when it starts the session and every time it continues it. A process without that number was not started so: an
# older client that knows nothing of duty continued the session as an ordinary one (without the gate, with the
# session's other tools and the person's own context back), or the session was taken up by hand. Its duty is stopped
# there (duty_unguarded_stop), with the service and on this machine, and the owner hears of it from the service: nothing
# more of that duty is shown to such a process or done from it. A duty the person started in a session of their own
# (gated: false) was never behind the gate, and is not this.
DUTY_UNGUARDED = t('cli.duty.agent.unguarded')
DUTY_UNGUARDED_SUMMARY = t('cli.duty.unguardedSummary')
# …said instead when Dazi could not be told (no connection, the login gone): only this computer has stopped the duty, and
# the panel may still show it on until the person turns it off there.
DUTY_UNGUARDED_LOCAL = t('cli.duty.agent.unguardedLocal')


def duty_unguarded(command):
    """For a command of the duty's (DUTY_ALLOWED_COMMANDS, goal-wait among them): this session's seat, as (agent,
    session, path, seat), when it is one the Dazi client started behind the gate (gated: true) for a duty and this
    process does not carry that duty's number (duty_asked_for); None otherwise. Only reads."""
    if command not in DUTY_ALLOWED_COMMANDS and command not in DUTY_FORMER_LOOKUPS:
        return None
    try:
        agent, session = agent_session()
    except ValueError:
        return None
    if not agent or not session:
        return None
    path = home() / 'goals' / (re.sub(r'[^A-Za-z0-9_.-]', '_', f'{agent}-{session}') + '.json')
    seat = (read_json(path, {}) or {}) if path.exists() else {}
    if not (isinstance(seat, dict) and seat.get('duty') and seat.get('gated') is True):
        return None
    if duty_asked_for() == seat.get('duty'):
        return None
    return agent, session, path, seat


def duty_unguarded_stop(config, agent, session, path, seat):
    """duty_unguarded's seat: its duty is stopped with the service, by its number, with the leader's key and a summary
    that says why (the service tells the owner, as for any stop by the agent); then it ends here as any duty does
    (duty_seat_end: the mark that it has ended, gated, first, then the seat goes), whether or not the service could be
    reached, so that no client continues it again. What the command prints: DUTY_UNGUARDED where the service answered,
    DUTY_UNGUARDED_LOCAL where it could not be told (this computer alone has stopped it)."""
    told = False
    try:
        project = next((p['id'] for p in (personal_session()[3].get('projects') or []) if p.get('personalSpace')), None)
        key = duty_key_headers(seat)
        ContextClient(config, project).call('duty/stop', 'POST', {'dutyId': seat['duty'], 'summary': DUTY_UNGUARDED_SUMMARY},
                                            **({'extra_headers': key} if key else {}))
        told = True
    except Exception as error:
        goal_log('值守会话没有值守的限制，服务端那边没停成：' + str(error))
    duty_seat_end(path, agent, session, duty_generation(seat), gated=True)
    return DUTY_UNGUARDED if told else DUTY_UNGUARDED_LOCAL


DUTY_START_BUSY =t('cli.duty.agent.startBusy')


DUTY_PHRASE_AGENTS = ('claude', 'codex', 'workbuddy', 'dsh')


def duty_phrase_path(agent, session):
    name = hashlib.sha256(f'{agent}\0{session}'.encode()).hexdigest()[:32]
    return home() / 'duty-phrase' / (name + '.json')


def duty_phrase_user(client=None):
    deadline = time.monotonic() + DUTY_CHECK_REQUEST_TIMEOUT
    try:
        if client is None:
            me = personal_session(deadline=deadline)[3]
        else:
            if client.mode != 'personal':
                return None
            status, me = auth_me(client.opener, client.platform, client.credential, deadline)
            if status != 200:
                return None
        user = (me.get('user') or {}).get('id')
        return user if isinstance(user, str) and user.strip() else None
    except Exception:
        return None


def duty_phrase_mark_user(agent, session, path=None):
    mark = _read_json_unlocked(path or duty_phrase_path(agent, session))
    at = mark.get('at') if isinstance(mark, dict) else None
    if (isinstance(at, (int, float)) and 0 <= time.time() - at <= 600
            and mark.get('agent') == agent and mark.get('session') == session and isinstance(mark.get('user'), str)):
        return mark['user']
    return None


def duty_phrase_take(agent, session, client=None):
    path = duty_phrase_path(agent, session)
    taken = path.with_suffix(f'.{secrets.token_hex(8)}.taken')
    try:
        path.replace(taken)
        try:
            user = duty_phrase_mark_user(agent, session, taken)
            return bool(user) and user == duty_phrase_user(client)
        finally:
            taken.unlink()
    except OSError:
        return False


def duty_start_locked(client, agent, session, path, entry=None):
    """duty-start, with this session's start lock held (duty_command): the seat is read as it is now, and a session
    whose duty has ended meanwhile (one the client started for that duty alone) starts none."""
    ended = duty_ended_here('duty-start')
    if ended:
        return {'_dutyOnly': True, '_dutyOutput': [ended]}
    seat = read_json(path, {}) or {}
    if not (isinstance(seat, dict) and (seat.get('group') or seat.get('duty'))):
        # A remnant (a turn written as a seat went) is no seat.
        seat = {}
    if entry and duty_generation(seat) != tuple(entry):
        # It came in to go on with a duty this session no longer leads (its seat went while this start waited for the
        # lock): that duty is over here, and nothing new is started in its place.
        return {'_dutyOnly': True, '_dutyOutput': [duty_ended_note(agent, session) or DUTY_OVER_HERE]}
    if agent not in DUTY_LEAD_AGENTS:
        raise ValueError(DUTY_AGENT_REFUSAL)
    if seat and not seat.get('duty'):
        # The seat file would be written over below, and the goal it stands for would lose this session unawares.
        raise ValueError(DUTY_SEAT_TAKEN)
    # Whether the gate (hook duty-gate) let this command through: the client that started this session holds it to
    # the duty's commands. Told to the service, kept in the seat, and said to the agent when it is not so. Only
    # Claude is ever started behind it; any other client has no gate to have passed.
    # Only the gate's own mark for this very start counts: a session that was behind it once may have been resumed
    # since without it. Two starts at once in one session: the second finds no mark and is said to be without the gate
    # (said too little, never too much).
    gated = duty_gate_taken(agent, session) if agent == 'claude' else False
    revive_codex_watchers()
    # As goal-start does for a Codex leader: a Codex that cannot queue a line into this session could never be woken.
    binary = codex_binary() if agent == 'codex' else None
    if agent == 'codex' and not binary:
        raise ValueError(t('cli.goal.codexTooOld'))
    body = {'agent': agent, 'session': session, 'requestId': os.urandom(16).hex(), 'gated': gated}
    if seat.get('duty'):
        # This session leads a duty already: this start goes on with that one, by its number. Turned off meanwhile (the
        # person in the panel, before this session heard of it), it is refused, and nothing new is started from here.
        body['dutyId'] = seat['duty']
    elif duty_asked_for():
        # The client started this session for the duty the panel asked for: that one, by its number. Turned off before
        # this start came (the person changed their mind), it is refused, and nothing new is started either.
        body['dutyId'] = duty_asked_for()
    elif agent in DUTY_PHRASE_AGENTS and duty_phrase_take(agent, session, client):
        body['takeDispatch'] = True
    # A stop of that duty from here on leaves a mark later than this: the seat is then not written back (duty_seat_write).
    asked_at = time.time()
    try:
        try:
            result = client.call('duty/start', 'POST', body)
        except DaziHTTPError as error:
            # A service that does not know gated yet refuses the whole request before anything is done (onlyFields):
            # asked again without it, the duty starts as it did before. The duty's number is never left out: without
            # it a start meant for one duty could start another.
            # An older service speaks Chinese only; one that gives the request's own code says REQUEST_FIELDS_UNSUPPORTED.
            unsupported = error.status == 400 and (error.code == 'REQUEST_FIELDS_UNSUPPORTED' or (error.code == 'DUTY_INVALID' and '不支持的字段' in str(error.reason or '')))
            if 'dutyId' in body or not unsupported:
                raise
            result = client.call('duty/start', 'POST', {key: value for key, value in body.items() if key != 'gated'})
    except DaziHTTPError as error:
        if error.status == 400 and error.code == DUTY_AGENT_UNSUPPORTED:
            raise ValueError(DUTY_AGENT_REFUSAL) from None
        if error.status == 409 and error.code == 'DUTY_ENDED' and body.get('dutyId'):
            # The duty this start was for is off: a seat of it goes, and nothing new is started from here.
            if seat.get('duty'):
                duty_seat_end(path, agent, session, duty_generation(seat), gated=seat.get('gated') is True)
            else:
                # No seat of it here yet (the session the client started for it): the mark that it has ended is left
                # all the same, under the seat's lock and only while there is still no seat, so that the duty commands
                # of this session say it is over from now on and never look up the duty on now (a later one) instead.
                try:
                    with _goal_state_lock(path, strict=True):
                        if not (_read_json_unlocked(path) or {}):
                            duty_ended_mark(agent, session, body['dutyId'], gated=gated)
                except TimeoutError:
                    goal_log('值守席位的锁没拿到，这次没有留结束标记：' + str(path))
            over = seat.get('gated') is True if seat.get('duty') else gated
            return {'_dutyOnly': True, '_dutyOutput': [DUTY_START_ENDED] + ([DUTY_GATED_OVER] if over else [])}
        raise
    duty = result.get('duty') if isinstance(result.get('duty'), dict) else {}
    goal = result.get('goal') if isinstance(result.get('goal'), dict) else {}
    group = result.get('group') if isinstance(result.get('group'), dict) else {}
    # The desktop client reads the seat's duty as a string: an object there and it cannot read the seat at all.
    duty_id = duty.get('id')
    group_id = group.get('id') or duty.get('groupId')
    rules = result.get('rules')
    if not isinstance(duty_id, str) or not duty_id:
        raise ValueError(t('cli.duty.noDutyId'))
    if not isinstance(group_id, str) or not group_id:
        raise ValueError(t('cli.duty.noDutyGroup'))
    if not isinstance(rules, str) or not rules.strip():
        raise ValueError(t('cli.duty.noDutyRules'))
    key = result.get('leadKey')
    if not duty_key_valid(key):
        # Without its key the leader could settle nothing: the duty the service has just opened is closed again,
        # as far as it can be, and no seat is written. What the key was is never said.
        try:
            # This duty by its number: one started meanwhile by another session is not the one turned off.
            client.call('duty/stop', 'POST', {'dutyId': duty_id})
        except Exception:
            pass
        raise ValueError(DUTY_KEY_MISSING)
    cursor = int(result.get('cursor') or 0)
    # The seat keeps the fields every seat has (pid, codex), which the desktop client reads. How the leader waits is
    # goal-start's: Claude and WorkBuddy with goal-wait in the background; Codex is woken by its watcher, started
    # here as goal-start starts it; Antigravity waits in its Stop hook, which finds this seat by itself.
    state = {'group': group_id, 'goal': goal.get('id') or duty.get('goalId'), 'agent': agent, 'session': session, 'role': 'lead', 'level': 'act', 'cursor': cursor, 'notified': cursor, 'waitPid': None, 'pid': None, 'codex': None, 'cwd': os.getcwd(), 'duty': duty_id, 'dutyKey': key, 'dutyItems': [], 'gated': gated,
         'dutyHost': duty_platform_address(client.platform),
         **({'dutyUser': duty['userId']} if duty.get('userId') else {}),
         # The command line as this session runs it (agent_vault): what the Stop hook names in its hint too.
         'vault': str(agent_vault())}
    # Whole, over an earlier duty's seat of this session as well: its key and its duty are of no more use.
    written = duty_seat_write(path, state, asked_at=asked_at)
    if written is None:
        # Turned off while this start was on its way: the seat is not written back over the stop.
        return {'_dutyOnly': True, '_dutyOutput': [DUTY_START_ENDED] + ([DUTY_GATED_OVER] if gated else [])}
    state = dict(written)
    warning = ''
    if agent == 'codex':
        try:
            state['pid'] = launch_goal_watch(group_id, session, binary)
            state['codex'] = binary
            write_json(path, state)
        except ValueError as error:
            goal_log(error)
            goal_set_error(error)
            warning = str(error)
    # The seat says it is a duty session now: what an earlier duty of this session left went with the seat's writing
    # (duty_seat_write), in the same step.
    expires = goal.get('expiresAt')
    ungated = [] if gated else [DUTY_UNGATED if agent == 'claude' else DUTY_UNGATED_CLIENT.format(name=DUTY_AGENT_NAMES.get(agent, agent))]
    return {'_dutyOnly': True, '_dutyOutput': [
        (t('cli.duty.agent.startedUntil', group=group.get('name') or t('cli.duty.defaultGroup'), expires=expires) if expires else
         t('cli.duty.agent.started', group=group.get('name') or t('cli.duty.defaultGroup'))),
        *ungated,
        '',
        rules,
        '',
        *duty_usage_lines(agent_vault(), os.name == 'nt', background=agent in DUTY_DOORBELL_AGENTS),
        '',
        DUTY_COLLEAGUE_NOTE,
        DUTY_RISK_NOTE,
        t('cli.duty.item.scope'),
        '',
        goal_next(agent, 'lead', group_id, duty=True) + (t('cli.duty.agent.warning', warning=warning) if warning else ''),
    ]}


def duty_command(client, args):
    command = args.command
    session_item = getattr(args, '_duty_session_item', None)
    # Asked once more now that the service has been reached: the seat may have gone in between (the duty ended). The
    # command is then this ended duty's, and nothing of a duty begun since is looked up or done in its place.
    ended = duty_ended_here(command) if not session_item and command != 'duty-start' else None
    if ended:
        return {'_dutyOnly': True, '_dutyOutput': [ended]}
    try:
        agent, session = agent_session()
    except ValueError:
        if session_item or command not in ('duty', 'duty-stop'):
            raise ValueError(t('cli.duty.noSession')) from None
        agent = session = None
    path = goal_state_path(agent, session) if session and not session_item else None
    seat = (read_json(path, {}) or {}) if path else {}
    entry = getattr(args, '_duty_entry', None)
    if entry and command != 'duty-start' and duty_generation(seat) != tuple(entry):
        # The command came in as that duty's, which this session no longer leads: it is over here, and the duty there is
        # now (a later one) is not this command's to look at, stop or act on.
        return {'_dutyOnly': True, '_dutyOutput': [duty_ended_note(agent, session) or DUTY_OVER_HERE]}
    if command == 'duty-start':
        # One duty-start at a time in a session: two at once (the agent running it twice) each get a key, and the one
        # answered first but written last would leave a key the service no longer takes in the seat.
        with ExitStack() as held:
            try:
                held.enter_context(_goal_state_lock(Path(str(path) + '.start'), strict=True, wait=DUTY_START_WAIT))
            except TimeoutError:
                raise ValueError(DUTY_START_BUSY) from None
            return duty_start_locked(client, agent, session, path, entry=getattr(args, '_duty_entry', None))
    if command == 'duty-stop':
        # The leader's key goes with it from this session's duty seat, as with the four that settle an item.
        key = duty_key_headers(seat)
        body = {'summary': args.summary} if args.summary else {}
        if seat.get('duty'):
            # The duty this session leads, by its number: a stop that arrives late, after another duty has begun, turns
            # nothing off (the service answers stale).
            body['dutyId'] = seat['duty']
        else:
            # No duty of this session's (its person said 停止值守 in a session of theirs): the one that is on now, named.
            now = client.call('duty')
            shown = now.get('duty') if isinstance(now, dict) and isinstance(now.get('duty'), dict) else {}
            if not isinstance(now, dict) or now.get('state') in (None, 'off') or not shown.get('id'):
                return {'_dutyOnly': True, '_dutyOutput': [t('cli.duty.agent.alreadyOff')]}
            body['dutyId'] = shown['id']
        result = client.call('duty/stop', 'POST', body, **({'extra_headers': key} if key else {}))
        # As goal-close does: the seat goes, and the goal-wait left hanging on it ends by itself when it finds it gone.
        # Only a duty seat: a session that holds a seat in some other goal keeps it. The session stays a duty session
        # until its person speaks again (duty_ended). Stale or not, the duty of this seat is over.
        # The mark that it has ended goes down before the seat goes, and only this duty's seat goes (duty_seat_end).
        if path and seat.get('duty'):
            duty_seat_end(path, agent, session, duty_generation(seat))
        if isinstance(result, dict) and result.get('stale'):
            # The answer names the duty that is on now, a later one: none of it is this session's to see.
            later = t('cli.duty.agent.stopStale')
            over = DUTY_GATED_OVER if path and seat.get('duty') and seat.get('gated') is True else \
                (t('cli.duty.agent.stillLimited') if path and seat.get('duty') else '')
            return {'_dutyOnly': True, '_dutyOutput': [line for line in (later, over) if line]}
        if isinstance(result, dict):
            later = ''
            if path and seat.get('duty') and seat.get('gated') is True:
                # Started by the Dazi client for this duty alone: the session ends with it.
                result['next'] = DUTY_GATED_OVER
                result['_dutyOutput'] = [line for line in (later, DUTY_GATED_OVER) if line]
            else:
                result['next'] = sentences(later or t('cli.duty.agent.stopped'),
                                            t('cli.duty.agent.stillLimited') if path and seat.get('duty') else '')
        return result
    downloading = command == 'message'
    item_number = args.message_id if downloading else (getattr(args, 'item', None) or session_item)
    if (command == 'duty' or downloading) and item_number:
        # The designated item session identifies itself by agent and session. A duty leader uses its seat key.
        if session_item:
            item_key = duty_item_key_headers()
            if not item_key:
                return {'_dutyOnly': True, '_dutyOutput': [DUTY_ITEM_KEY_MISSING]}
            options = {'query': {'agent': agent, 'session': session}, 'extra_headers': item_key}
        else:
            key = duty_key_headers(seat)
            if downloading and not key:
                raise ValueError(t('cli.duty.files.seatRequired'))
            options = {'extra_headers': key} if key else {}
        lookup = 'duty/items/by-message/' + quote(args.message_id, safe='') if downloading else 'duty/items/' + quote(duty_item_id(item_number, seat, session_item), safe='')
        result = client.call(lookup, **options)
        result = result if isinstance(result, dict) else {}
        item = result.get('item') if isinstance(result.get('item'), dict) else result
        if downloading:
            if (item.get('messageId') != args.message_id or session_item and item.get('id') != session_item
                    or item.get('gone') or item.get('state') not in ('claimed', 'escalated')):
                raise ValueError(t('cli.duty.files.outside'))
            if not item.get('fileIds'):
                raise ValueError(t('cli.duty.files.noFiles'))
            root = duty_download_root()
            root.mkdir(mode=0o700, exist_ok=True)
            if root.resolve() != root or (hasattr(os, 'getuid') and (root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077)):
                raise ValueError(t('cli.duty.files.unsafe'))
            saved = []
            for file_id in dict.fromkeys(item.get('fileIds') or []):
                folder = tempfile.mkdtemp(dir=root)
                saved.append(client.download(file_id, folder, message_id=args.message_id, duty=options))
            if saved and seat.get('gated'):
                with _goal_state_lock(path):
                    current = _read_json_unlocked(path, {}) or {}
                    if duty_generation(current) != duty_generation(seat):
                        raise ValueError(t('cli.duty.files.ended'))
                    current['dutyFiles'] = current.get('dutyFiles', []) + [f['path'] for f in saved]
                    _write_json_unlocked(path, current)
            return {'messageId': args.message_id, 'attachments': item.get('attachments') or [], 'saved': saved}
        result.pop('leadKey', None)
        item.pop('leadKey', None)
        # 文字类附件的全文印在原话下面，太长的分几次读（--from）。
        duty_attach_texts(client, item, options, seat.get('gated') is True or bool(session_item) and agent == 'claude',
                          getattr(args, 'attach_from', None) or 0)
        said = duty_item_lines(item)
        for key in [key for key in item if str(key).startswith('_')]:
            item.pop(key)
        if session_item:
            how = result.pop('how', None)
            rules = result.pop('rules', None)
            if how:
                said += ['', how]
            if rules:
                said += ['', t('cli.duty.dispatch.rules'), rules]
        # The JSON keeps the item without the words already printed above, as goal-wait does.
        for words in ('text', 'preview', 'ownerAnswer', 'materials'):
            item.pop(words, None)
        if isinstance(item.get('context'), list):
            item['context'] = [{k: v for k, v in entry.items() if k != 'text'} if isinstance(entry, dict) else entry for entry in item['context']]
        result['_dutyOutput'] = said
        if seat.get('duty') and (item.get('id') or item.get('itemId')):
            duty_remember_items(path, [item.get('id') or item.get('itemId')], duty_generation(seat))
        return result
    if command == 'duty':
        result = client.call('duty')
        shown_now = result.get('duty') if isinstance(result, dict) and isinstance(result.get('duty'), dict) else {}
        if seat.get('duty') and shown_now.get('id') and shown_now.get('id') != seat['duty']:
            # The duty on now is a later one, not this session's: none of it is printed here, and this one is over.
            return {'_dutyOnly': True, '_dutyOutput': [DUTY_OVER_HERE]}
        items = client.call('duty/items', query={'state': 'claimed,escalated'}).get('items') or []
        # Only this duty's items. Which duty is this one: this seat's own, else the one the service says is on.
        shown = result.get('duty') if isinstance(result.get('duty'), dict) else {}
        current = seat.get('duty') or (shown.get('id') if result.get('state') not in (None, 'off') else None)
        began = _duty_time(shown.get('startedAt')) if current and shown.get('id') == current else None
        def this_duty(item):
            if 'dutyId' in item:
                return bool(current) and item.get('dutyId') == current
            # An item that does not say which duty it is of: this duty's when it came in after this duty began.
            came = _duty_time(item.get('createdAt'))
            return began is not None and came is not None and came >= began
        items = [item for item in items if isinstance(item, dict) and this_duty(item)]
        # Apart: what the agent has taken and not settled, what waits for the owner to decide, and what the owner has
        # decided and waits for the agent's one reply.
        result['holding'] = [item for item in items if item.get('state') != 'escalated']
        result['waitingOwner'] = [item for item in items if item.get('state') == 'escalated' and not item.get('ownerAnsweredAt')]
        result['ownerAnswered'] = [item for item in items if item.get('state') == 'escalated' and item.get('ownerAnsweredAt')]
        # The key is the seat's alone: whatever the service may say, it is not printed.
        result.pop('leadKey', None)
        shown.pop('leadKey', None)
        line = lambda item: t('cli.duty.itemLine', id=str(item.get('id') or item.get('itemId') or '')[:8], where=_duty_where(item), sender=_duty_sender(item), text=' '.join(str(item.get('preview') or '').split())[:60] or t('cli.duty.noText'))
        said = [t('cli.duty.agent.holding') if result['holding'] else t('cli.duty.agent.holdingNone')] + [line(item) for item in result['holding']]
        said += [t('cli.duty.agent.waitingOwner') if result['waitingOwner'] else t('cli.duty.agent.waitingOwnerNone')] + [line(item) + (t('cli.duty.agent.askSuffix', ask=' '.join(str(item['ask']).split())) if item.get('ask') else '') for item in result['waitingOwner']]
        said += [t('cli.duty.agent.ownerAnswered') if result['ownerAnswered'] else t('cli.duty.agent.ownerAnsweredNone')] + [line(item) + t('cli.duty.agent.saidSuffix', answer=' '.join(str(item.get('ownerAnswer') or '').split()) or t('cli.duty.noText')) for item in result['ownerAnswered']]
        if result['ownerAnswered']:
            said.append(t('cli.duty.agent.answeredTodo'))
        # This session's duty has ended and its seat is gone: what that means for the session is said first.
        ended = None if seat.get('duty') else duty_ended_note(agent, session)
        if ended:
            said = [ended, ''] + said
        result['_dutyOutput'] = said
        if seat.get('duty'):
            duty_remember_items(path, [item.get('id') or item.get('itemId') for item in items], duty_generation(seat))
        return result
    body = {'agent': agent, 'session': session}
    if command == 'duty-reply':
        if not args.text or not args.text.strip():
            raise ValueError(t('cli.duty.replyNeedsText'))
        body = {'text': args.text, **body}
        if args.note:
            body['note'] = args.note
    elif command == 'duty-escalate':
        if args.credential:
            body.update(credential=True, urgent=True)
        else:
            body = {'ask': args.ask, **({'suggest': args.suggest} if args.suggest else {}), **body}
            if args.urgent:
                body['urgent'] = True
    elif command == 'duty-decline':
        body = {'reason': args.reason, **body}
    elif args.why:
        body = {'why': args.why, **body}
    # The leader's key goes with these four from this session's duty seat; a session without one sends none.
    key = duty_key_headers(seat)
    if session_item:
        key = duty_item_key_headers()
        if not key:
            return {'_dutyOnly': True, '_dutyOutput': [DUTY_ITEM_KEY_MISSING]}
    try:
        return client.call('duty/items/' + quote(duty_item_id(args.item, seat, session_item), safe='') + '/' + DUTY_ITEM_ACTIONS[command], 'POST', body,
                           **({'extra_headers': key} if key else {}))
    except DaziHTTPError as error:
        # Both are an answer, not a failure: the agent is to stop here, not to try again.
        if error.status == 409 and error.code == 'DUTY_ALREADY_HANDLED':
            return {'_dutyOnly': True, '_dutyOutput': [t('cli.duty.agent.alreadyHandledWhy', reason=error.reason) if error.reason else t('cli.duty.agent.alreadyHandled')]}
        # Only the service's own speech limit has handed the item to the owner. Any other 429 (a gateway's, say) came
        # before anything was done: the item is still the agent's.
        if error.status == 429 and error.code == 'DUTY_SPEECH_LIMIT':
            return {'_dutyOnly': True, '_dutyOutput': [t('cli.duty.agent.limitReached')]}
        if error.status == 429:
            raise RuntimeError(t('cli.duty.agent.stillYours', error=error)) from None
        raise


def goal_log(message):
    try:
        path = home() / 'goals' / 'goal-watch.log'
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a', encoding='utf8') as handle:
            handle.write(time.strftime('%Y-%m-%d %H:%M:%S ') + str(message) + '\n')
    except OSError:
        pass


def goal_next(agent, role, group, queued=0, duty=False):
    vault = agent_vault()
    if duty and agent in DUTY_DOORBELL_AGENTS:
        # A duty's leader: its background wait is a doorbell (DUTY_DOORBELL_AGENTS), what is there is taken in front.
        return t('cli.goal.agent.next.dutyBackground', vault=vault, group=group, hint=duty_doorbell_hint(group))
    if role == 'seat' and queued > 0:
        next_step = t('cli.goal.agent.next.queued', count=queued, vault=vault, group=group)
        if agent in ('claude', 'workbuddy'):
            return sentences(next_step, t('cli.goal.agent.next.queuedBackground', vault=vault, group=group))
        return next_step
    prefix = t('cli.goal.agent.next.idle', vault=vault, group=group)
    if agent in ('claude', 'workbuddy'):
        original = t('cli.goal.agent.next.background', vault=vault, group=group)
        return sentences(prefix, original) if role == 'seat' else original
    if agent == 'codex':
        original = t('cli.goal.agent.next.codex')
        return sentences(prefix, original) if role == 'seat' else sentences(t('cli.goal.agent.next.registered'), original)
    if agent == 'antigravity':
        original = t('cli.goal.agent.next.antigravity')
        return sentences(prefix, original) if role == 'seat' else sentences(t('cli.goal.agent.next.registered'), original)
    return t('cli.goal.agent.next.other')


def antigravity_hook_recent(session, max_age=15 * 60):
    path = home() / 'antigravity' / (hashlib.sha256(str(session).encode()).hexdigest()[:24] + '.json')
    state = read_json(path, {}) or {}
    try:
        return float(state.get('at', 0)) >= time.time() - max_age
    except (TypeError, ValueError):
        return False


def _goal_error_owner():
    try:
        return agent_session()
    except ValueError:
        return None, None


def _goal_error_read(path, strict=False):
    try:
        raw = path.read_text(encoding='utf8').strip()
    except PermissionError:
        if strict:
            raise
        return None
    except OSError:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        data = None
    # Before 1.30.4 the file held only the text, with no owner.
    return data if isinstance(data, dict) else {'message': raw}


def _goal_legacy_error_path():
    # Before 1.30.4 every watcher wrote this one file, so two failing watchers overwrote each other.
    return home() / 'goals' / 'goal-watch.error'


def _goal_error_path(session):
    """Each session's watcher has a file of its own: two watchers failing at once cannot overwrite each other."""
    safe = re.sub(r'[^A-Za-z0-9_.-]', '_', str(session))
    return home() / 'goals' / 'errors' / (safe + '.json')


def _goal_error_claim(path):
    """Take the file away before reading it. A rename succeeds for only one caller, so of two goal commands run at the
    same moment only one hands the error on; the other finds nothing."""
    claimed = path.with_name(f'{path.name}.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(4)}.claimed')
    if not _goal_error_retry(lambda: os.rename(path, claimed)):
        return None
    try:
        got = {}
        _goal_error_retry(lambda: got.update(data=_goal_error_read(claimed, strict=True)))
        return got.get('data')
    finally:
        _goal_error_retry(lambda: claimed.unlink(missing_ok=True))


def _goal_error_retry(step):
    """Windows briefly refuses to rename or open a file someone else has just written or is renaming (sharing
    violation). That is "not yet", not "gone": try again. Gone (FileNotFoundError) is a plain no."""
    for _ in range(50):
        try:
            step()
            return True
        except FileNotFoundError:
            return False
        except PermissionError:
            time.sleep(0.01)
        except (OSError, ValueError):
            return False
    return False


def goal_last_error():
    """What went wrong with this session's own watcher, said once. Another seat's trouble is not this session's warning,
    and what was already said is not said again on every later goal command."""
    agent, session = _goal_error_owner()
    said = []
    if session:
        data = _goal_error_claim(_goal_error_path(session))
        if data and data.get('message'):
            said.append(str(data['message']))
    legacy = _goal_legacy_error_path()
    data = _goal_error_read(legacy)
    owner = (data or {}).get('session')
    if data and data.get('message') and (owner == session if owner else agent == 'codex'):
        data = _goal_error_claim(legacy)
        if data and data.get('message'):
            said.append(str(data['message']))
    return t('cli.core.clauseSeparator').join(said)


def goal_set_error(message, session=None):
    try:
        owner = session or _goal_error_owner()[1]
        path = _goal_error_path(owner) if owner else _goal_legacy_error_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        staged = path.with_name(f'{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp')
        staged.write_text(json.dumps({'message': str(message), 'session': owner, 'at': time.time()}, ensure_ascii=False), encoding='utf8')
        if not _goal_error_retry(lambda: os.replace(staged, path)):
            staged.unlink(missing_ok=True)
    except OSError:
        pass


def goal_clear_error(session):
    """A watcher that works again clears its own trouble, not someone else's."""
    try:
        _goal_error_path(session).unlink(missing_ok=True)
    except OSError:
        pass
    legacy = _goal_legacy_error_path()
    data = _goal_error_read(legacy)
    if data is not None and data.get('session') in (None, session):
        try:
            legacy.unlink(missing_ok=True)
        except OSError:
            pass


def goal_target(client, target):
    if not target:
        agent, session = agent_session()
        state = read_json(goal_state_path(agent, session), {}) or {}
        if state.get('group'):
            return state['group']
        mine = client.goal('/mine')
        goals = mine.get('goals') or []
        if len(goals) != 1:
            raise ValueError(t('cli.goal.manyGoals') if goals else t('cli.goal.noGoal'))
        target = (goals[0].get('group') or {}).get('id') or (goals[0].get('goal') or {}).get('groupId')
        if target:
            return target
        raise ValueError(t('cli.goal.noGroupId'))
    listing = client.call('groups', query={'all': 1})
    matches = ([g for g in listing.get('groups', []) if g.get('id') == target] or
               [g for g in listing.get('groups', []) if len(target) >= 8 and g.get('id', '').startswith(target)] or
               [g for g in listing.get('groups', []) if g.get('name') == target])
    if not matches:
        raise ValueError(t('cli.goal.groupNotFound'))
    if len(matches) != 1:
        raise ValueError(t('cli.goal.groupAmbiguous'))
    return matches[0]['id']


def codex_binary(session=None):
    candidates = []
    configured = os.environ.get('DAZI_CODEX_BIN')
    if configured:
        candidates.append(configured)
    candidates += [shutil.which(name) for name in ('codex', 'codex.cmd', 'codex.exe')]
    if os.name == 'nt':
        root = Path(os.environ.get('LOCALAPPDATA', '')) / 'OpenAI' / 'Codex' / 'bin'
        candidates += [str(path) for path in sorted(root.glob('*/codex.exe'), key=lambda p: p.stat().st_mtime if p.exists() else 0, reverse=True)]
        candidates.append(str(root / 'codex.exe'))
    session = session or os.environ.get('CODEX_THREAD_ID') or (os.environ.get('DAZI_SESSION_ID') if sending_agent() == 'codex' else None)
    probe = ['exec', 'resume', '--help'] if session and codex_wake_mode(session) == 'resume' else ['queue', '--help']
    seen = set()
    for candidate in candidates:
        if not candidate or candidate in seen:
            continue
        seen.add(candidate)
        try:
            kwargs = {'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL, 'timeout': 15}
            if os.name == 'nt':
                kwargs['creationflags'] = 0x08000000
            if subprocess.run([candidate, *probe], **kwargs).returncode == 0:
                return candidate
        except (OSError, subprocess.SubprocessError):
            continue
    return None


def codex_session_meta(session):
    """The first line of the session's own record: who started it (originator) and in which folder (cwd)."""
    if re.fullmatch(r'[A-Za-z0-9_-]+', session):
        root = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
        for path in root.glob(f'**/rollout-*-{session}.jsonl'):
            try:
                with path.open(encoding='utf8') as stream:
                    payload = json.loads(stream.readline()).get('payload', {})
                if isinstance(payload, dict):
                    return payload
            except (OSError, ValueError, AttributeError):
                pass
    return {}


def codex_wake_mode(session):
    return 'resume' if codex_session_meta(session).get('originator') == 'codex_exec' else 'queue'


def codex_session_cwd(session):
    folder = codex_session_meta(session).get('cwd')
    return folder if isinstance(folder, str) and folder and os.path.isdir(folder) else None


def ending_event_key(events):
    for event in reversed(events):
        if event.get('type') == 'closed':
            if event.get('messageId'):
                return {'messageId': event['messageId']}
            if event.get('seq') is not None:
                return {'seq': event['seq']}
            break
    return None


def ending_already_queued(state):
    return bool(state.get('goal')) and state.get('endingQueued') == state['goal']


def revive_codex_watchers(exclude_session=None):
    seats = home() / 'goals'
    # Discard legacy terminal messages, including those left without a seat.
    for cache in sorted(seats.glob('codex-*.endings')):
        if cache.is_file():
            try:
                cache.unlink(missing_ok=True)
            except PermissionError:
                goal_log('旧结束正文缓存暂时无法删除，下次检查时重试')
    # Sorted: directory order differs between systems (by name on NTFS, by hash on ext4), and the order seats are
    # revived in should not.
    for path in sorted(seats.glob('codex-*.json')):
        state = read_json(path, {}) or {}
        if state.get('session') == exclude_session:
            continue
        if state.get('group') and state.get('session') and not (state.get('wakeFailed') or ending_already_queued(state)) and not process_alive(state.get('pid')):
            try:
                launch_goal_watch(state['group'], state['session'], state.get('codex'))
            except (OSError, ValueError) as error:
                goal_log('目标等待程序未启动：' + str(error))


def launch_goal_watch(target, session, binary=None):
    kwargs = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL,
              'close_fds': True}
    if os.name == 'nt':
        kwargs['creationflags'] = 0x00000008 | 0x00000200 | 0x01000000
    else:
        kwargs['start_new_session'] = True
    command = [sys.executable, str(Path(__file__).resolve()), 'goal-watch', target, '--session', session]
    state_path = goal_state_path('codex', session)
    env = _codex_resume_env()
    for key in ('ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID'):
        env.pop(key, None)
    env['CODEX_THREAD_ID'] = session
    kwargs['env'] = env
    binary = binary or codex_binary(session)
    wake = codex_wake_mode(session)
    with _goal_state_lock(state_path, strict=True):
        state = _read_json_unlocked(state_path)
        if not state:
            raise ValueError(t('cli.goal.agent.noSeat'))
        if state.get('group') != target and state.get('session'):
            raise ValueError(t('cli.goal.seatMoved'))
        if state.get('wakeFailed') or ending_already_queued(state) or state.get('group') == target and process_alive(state.get('pid')):
            return state['pid']
        if 'endingQueued' in state:
            # Replay from the claim cursor. A legacy event key is compared with the reply.
            if not isinstance(state['endingQueued'], dict):
                state.pop('endingQueued')
            state.update(notified=state.get('cursor', 0), fallbackNotified=None)
        binary = binary or state.get('codex')
        if not binary:
            raise ValueError(t('cli.goal.codexTooOld'))
        state.update(group=target, agent='codex', session=session, wake=wake, codex=binary, pid=None)
        # Where a wake runs: the session's own folder from its record; else what the join saw; else unknown.
        folder = codex_session_cwd(session) or (state.get('cwd') if state.get('cwd') and os.path.isdir(state['cwd']) else None)
        if folder:
            state['cwd'] = folder
        else:
            state.pop('cwd', None)
        _write_json_unlocked(state_path, state)
        try:
            process = subprocess.Popen(command, **kwargs)
        except OSError:
            if os.name != 'nt':
                raise
            kwargs['creationflags'] = 0x00000008 | 0x00000200
            process = subprocess.Popen(command, **kwargs)
        state['pid'] = process.pid
        _write_json_unlocked(state_path, state)
        return process.pid


def _stop_codex_resume(process, reason=''):
    """End and reap a fallback process before the watcher leaves or starts another one."""
    if process is None:
        return
    pid = getattr(process, 'pid', None)
    terminated = False
    try:
        if process.poll() is None:
            if os.name == 'nt' and pid:
                try:
                    result = subprocess.run(
                        ['taskkill', '/PID', str(pid), '/T', '/F'],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        timeout=2, check=False,
                    )
                    terminated = result.returncode == 0
                    if not terminated:
                        goal_log('目标等待进程树结束失败，回退结束外层进程' + (f'（{reason}）' if reason else ''))
                except (OSError, subprocess.SubprocessError):
                    goal_log('目标等待找不到 taskkill，回退结束外层进程' + (f'（{reason}）' if reason else ''))
            elif os.name != 'nt' and pid:
                try:
                    os.killpg(os.getpgid(pid), signal.SIGTERM)
                    terminated = True
                except (OSError, ProcessLookupError):
                    pass
            if not terminated:
                process.kill()
    except (OSError, ProcessLookupError):
        pass
    try:
        process.wait(timeout=2 if os.name != 'nt' else 3)
    except (OSError, subprocess.TimeoutExpired):
        try:
            if os.name != 'nt' and pid:
                try:
                    os.killpg(os.getpgid(pid), signal.SIGKILL)
                except (OSError, ProcessLookupError):
                    process.kill()
            else:
                process.kill()
        except (OSError, ProcessLookupError):
            pass
        try:
            process.wait(timeout=1)
        except (OSError, subprocess.TimeoutExpired):
            goal_log('目标等待 exec resume 无法回收' + (f'（{reason}）' if reason else ''))


def _finish_codex_turn(process, deadline):
    if process is None:
        return
    try:
        process.wait(timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        _stop_codex_resume(process, '处理任务超时')


def _wake_taken(state, announced):
    if state.get('wakeAtCursor'):
        return state.get('takenAt') != state.get('wakeTakenAt')
    return int(state.get('cursor') or 0) >= announced


def _update_watched_seat(path, goal, **updates):
    # A wake can finish after the seat was claimed or replaced.
    with _goal_state_lock(path, strict=True):
        latest = _read_json_unlocked(path) or {}
        if latest.get('pid') == os.getpid() and latest.get('goal') == goal:
            latest.update(updates)
            _write_json_unlocked(path, latest)


def goal_watch(client, target, session):
    if sending_agent() not in (None, 'codex'):
        raise ValueError(t('cli.watch.codexOnly'))
    path = goal_state_path('codex', session)
    failures = 0
    binary = None
    binary_unavailable_logged = False
    waiting_since = None
    pending = None
    # On a duty seat, the duty events the pending wake is for (duty_wake_record): kept with the seat once it is queued.
    pending_woken = {}
    fallback_process = None
    fallback_message = None
    # The first look of a watcher that has just started asks again for what an earlier watcher looked at but that
    # was never taken: that one may have died right after looking.
    fresh = True
    processing = None
    processing_deadline = None
    direct_ending = False
    resume_started = None
    try:
        while True:
            state = read_json(path, {}) or {}
            if processing is not None:
                if processing.poll() is not None:
                    processing.wait()
                    processing = None
                elif time.monotonic() >= processing_deadline:
                    _stop_codex_resume(processing, '处理任务超时')
                    processing = None
            if state and state.get('pid') is None:
                waiting_since = waiting_since or time.monotonic()
                if time.monotonic() - waiting_since >= 30:
                    goal_log('目标等待程序启动超时')
                    _stop_codex_resume(fallback_process, '看门程序启动超时')
                    fallback_process = None
                    return {}
                time.sleep(0.1)
                continue
            if not state or state.get('pid') != os.getpid():
                if not state and direct_ending and fallback_process is not None:
                    # Taking the final event removes the seat before the headless turn finishes.
                    _finish_codex_turn(fallback_process, processing_deadline)
                    fallback_process = None
                _stop_codex_resume(fallback_process, '席位文件已删除或被其他进程接管')
                fallback_process = None
                return {}
            if binary is None:
                binary = state.get('codex') or codex_binary()
            if not binary:
                message = t('cli.watch.codexTooOld')
                if not binary_unavailable_logged:
                    goal_log(message)
                    goal_set_error(message, session)
                    binary_unavailable_logged = True
            announced = state.get('fallbackNotified')
            if announced is not None:
                if _wake_taken(state, announced):
                    if state.get('wake') == 'resume' and fallback_process is not None:
                        processing = fallback_process
                    else:
                        _stop_codex_resume(fallback_process, '会话已取走通知')
                    fallback_process = None
                    update_goal_state(path, {'fallbackNotified': None, 'wakeFailed': False})
                    if state.get('wakeEnding'):
                        _finish_codex_turn(processing, processing_deadline)
                        processing = None
                        return {}
                else:
                    now = time.time()
                    attempts = int(state.get('resumeAttempts', int(bool(state.get('fallbackAttempted')))))
                    if fallback_process is not None:
                        returncode = fallback_process.poll()
                        if returncode and fallback_message is not None and _codex_flag_rejected(fallback_process):
                            # Too old for the flag: call it the old way at once; this is not a new attempt.
                            _codex_skip_git[binary] = False
                            goal_log('这个 Codex 不认 ' + CODEX_SKIP_GIT_FLAG + '，去掉后马上再叫一次')
                            _stop_codex_resume(fallback_process, '参数不被接受')
                            fallback_process = None
                            try:
                                fallback_process = _start_codex_resume(binary, session, fallback_message)
                                resume_started = now
                            except (OSError, subprocess.SubprocessError) as error:
                                goal_log('目标等待无法使用 codex exec resume：' + str(error))
                            continue
                        if returncode is not None:
                            reason = _codex_last_line(fallback_process) if returncode else ''
                            goal_log('目标等待 exec resume 已退出：' + str(returncode) + (f'（{reason}）' if reason else ''))
                            if returncode and 'already has an active writer' in reason:
                                # Another real turn owns this thread. This is a busy reply, not a failed wake;
                                # keep the existing desktop notification and heartbeat until it can be taken.
                                attempts = max(0, attempts - 1)
                                state = update_goal_state(path, {'resumeAttempts': attempts,
                                                                'resumeAfter': now + GOAL_CODEX_RESUME_AFTER_SECONDS})
                            elif returncode and attempts >= GOAL_CODEX_RESUME_ATTEMPTS:
                                state = update_goal_state(path, {'resumeAfter': now})
                            _stop_codex_resume(fallback_process, '进程已退出')
                            fallback_process = None
                            if returncode == 0 and state.get('wakeEndingEvent') and state.get('wakeEnding'):
                                return {}
                        elif now - resume_started >= GOAL_CODEX_RESUME_MAX_SECONDS:
                            _stop_codex_resume(fallback_process, '进程超时')
                            goal_log('目标等待 exec resume 超时，已结束进程')
                            state = update_goal_state(path, {'resumeAfter': now if attempts >= GOAL_CODEX_RESUME_ATTEMPTS else now + GOAL_CODEX_RESUME_AFTER_SECONDS})
                            fallback_process = None
                    ready = now >= float(state.get('resumeAfter', float(state.get('fallbackStarted') or now) + GOAL_CODEX_RESUME_AFTER_SECONDS))
                    if ready and fallback_process is None and processing is None and not _goal_turn_active(state):
                        if attempts >= GOAL_CODEX_RESUME_ATTEMPTS:
                            with _goal_state_lock(path, strict=True):
                                latest = _read_json_unlocked(path) or {}
                                if latest.get('pid') != os.getpid():
                                    return {}
                                if (_wake_taken(latest, announced) or _goal_turn_active(latest) or
                                        any(latest.get(key) != state.get(key) for key in
                                            ('goal', 'fallbackNotified', 'wakeTakenAt', 'resumeAttempts'))):
                                    continue
                                latest['wakeFailed'] = True
                                _write_json_unlocked(path, latest)
                            message = t('cli.watch.wakeFailed')
                            goal_log(message)
                            goal_set_error(message, session)
                            if state.get('goal'):
                                try:
                                    (client or goal_client()).goal(quote(target, safe='') + '/goal/seats/wake-failed', 'POST',
                                        {'session': session, 'goalId': state['goal']}, timeout=10)
                                except Exception as error:
                                    goal_log('叫醒失败未能上报，停止心跳后仍会按掉线处理：' + str(error))
                            return {}
                        update_goal_state(path, {'resumeAttempts': attempts + 1, 'resumeAfter': now + GOAL_CODEX_RESUME_AFTER_SECONDS})
                        try:
                            if not binary:
                                raise FileNotFoundError(t('cli.watch.codexMissing'))
                            fixed = GOAL_ENDING_HINT if state.get('wakeEnding') or state.get('wakeEndingHint') else goal_wake_message(target)
                            fallback_process = _start_codex_resume(binary, session, fixed)
                            fallback_message = fixed
                            direct_ending = state.get('wake') == 'resume' and state.get('wakeEnding')
                            processing_deadline = time.monotonic() + GOAL_CODEX_RESUME_MAX_SECONDS
                            resume_started = now
                            goal_log('目标等待未取走通知，已改用 codex exec resume')
                            if direct_ending and state.get('wakeEndingEvent'):
                                _update_watched_seat(path, state.get('goal'), endingQueued=state['wakeEndingEvent'])
                        except (OSError, subprocess.SubprocessError) as error:
                            goal_log('目标等待无法使用 codex exec resume：' + str(error))
                            if attempts + 1 >= GOAL_CODEX_RESUME_ATTEMPTS:
                                update_goal_state(path, {'resumeAfter': now})
                                continue
                    if state.get('wakeEnding'):
                        time.sleep(1)
                        continue
            if pending is not None:
                next_cursor, ended, ending_key, taken_at_peek = pending
                fixed = GOAL_ENDING_HINT if ended else goal_wake_message(target)
                current = read_json(path, {}) or {}
                if current.get('pid') != os.getpid():
                    _stop_codex_resume(fallback_process, '席位文件已删除或被其他进程接管')
                    fallback_process = None
                    return {}
                if current.get('takenAt') != taken_at_peek and int(current.get('cursor') or 0) >= next_cursor:
                    pending = None
                    if ended:
                        return {'next': GOAL_ENDING_HINT}
                    continue
                if not ended and _goal_turn_active(current):
                    # Keep polling (and heartbeating) while the existing turn can take these events itself.
                    # A peek marks formal tasks announced at the server. Remember to recheck them with fresh=1
                    # after this turn, even if ordinary heartbeat polls no longer include the task.
                    if not current.get('wakeDeferred'):
                        _update_watched_seat(path, current.get('goal'), wakeDeferred=True)
                    pending = None
                    time.sleep(GOAL_WAIT_STEP_SECONDS)
                    continue
                announced = current.get('fallbackNotified')
                if not ended and announced is not None and not _wake_taken(current, announced):
                    # One queued wake takes all available events. A later batch extends its watermark without
                    # adding another desktop message or restarting its retry deadline.
                    with _goal_state_lock(path, strict=True):
                        latest = _read_json_unlocked(path) or {}
                        if (latest.get('pid') == os.getpid() and latest.get('goal') == current.get('goal')
                                and latest.get('fallbackNotified') == announced and not _wake_taken(latest, announced)
                                and latest.get('takenAt') == taken_at_peek):
                            updates = dict(notified=max(next_cursor, int(latest.get('notified') or 0)),
                                           fallbackNotified=max(next_cursor, int(announced)),
                                           wakeAtCursor=bool(latest.get('wakeAtCursor')) and next_cursor <= int(latest.get('cursor') or 0))
                            if latest.get('duty') and pending_woken:
                                previous = latest.get('dutyWoken') or {}
                                new = pending_woken['dutyWoken']
                                if previous.get('takenAt') == taken_at_peek:
                                    new = {**previous, 'keys': sorted(set(previous.get('keys') or []) | set(new['keys']))}
                                updates['dutyWoken'] = new
                            if any(latest.get(key) != value for key, value in updates.items()):
                                latest.update(updates)
                                _write_json_unlocked(path, latest)
                        elif (latest.get('pid') == os.getpid() and latest.get('goal') == current.get('goal')
                              and not latest.get('wakeDeferred')):
                            # The foreground took the old wake between our read and this lock. The new task
                            # may already be marked announced by peek; fresh must verify whether it was taken.
                            latest['wakeDeferred'] = True
                            _write_json_unlocked(path, latest)
                    pending = None
                    time.sleep(GOAL_WAIT_STEP_SECONDS)
                    continue
                direct = current.get('wake') == 'resume'
                queued_at = time.time()
                wake = {'notified': next_cursor, 'fallbackNotified': next_cursor, 'fallbackStarted': queued_at,
                        'resumeAfter': queued_at if direct else queued_at + GOAL_CODEX_RESUME_AFTER_SECONDS,
                        'resumeAttempts': 0, 'wakeEnding': direct and ended, 'wakeEndingHint': ended, 'wakeFailed': False,
                        'wakeTakenAt': current.get('takenAt'), 'wakeAtCursor': next_cursor <= int(current.get('cursor') or 0)}
                if direct and ended and isinstance(ending_key, dict):
                    wake['wakeEndingEvent'] = ending_key
                try:
                    if not direct:
                        if not binary:
                            raise FileNotFoundError(t('cli.watch.codexMissing'))
                        kwargs = {'check': True, 'capture_output': True, 'timeout': 60}
                        if os.name == 'nt':
                            kwargs['creationflags'] = 0x08000000
                        subprocess.run([binary, 'queue', '--thread', session, '--message', fixed], **kwargs)
                    with _goal_state_lock(path, strict=True):
                        latest = _read_json_unlocked(path) or {}
                        if latest.get('pid') != os.getpid() or latest.get('goal') != current.get('goal'):
                            return {}
                        if ended and not direct:
                            latest['endingQueued'] = ending_key
                        if not ended:
                            latest.pop('endingQueued', None)
                        if latest.get('fallbackNotified') != next_cursor or latest.get('wakeTakenAt') != latest.get('takenAt'):
                            latest.pop('wakeEndingEvent', None)
                            latest.update(wake)
                        if latest.get('duty'):
                            # What this wake told a duty seat of: a look that finds only that is not told again.
                            latest.update(pending_woken)
                        _write_json_unlocked(path, latest)
                    goal_clear_error(session)
                    failures = 0
                    pending = None
                    if ended and not direct:
                        # Nothing more will come. Stop any direct resume before the watcher leaves.
                        _stop_codex_resume(fallback_process, '目标已结束')
                        fallback_process = None
                        return {'next': GOAL_ENDING_HINT}
                except Exception as error:
                    failures += 1
                    message = t('cli.watch.queueFailed', error=error)
                    goal_log(message); goal_set_error(message, session)
                    if failures >= 5:
                        if (read_json(path, {}) or {}).get('pid') != os.getpid():
                            return {}
                        if ended:
                            # Leave the original registration and claim cursor for goal-wait.
                            _update_watched_seat(path, current.get('goal'), wakeFailed=True)
                            goal_log('结束提示连续五次排队失败，停止看门程序，原会话仍可运行 goal-wait 查看')
                            return {}
                        update_goal_state(path, wake)
                        failures = 0
                        pending = None
                    else:
                        time.sleep(min(GOAL_WAIT_MAX_BACKOFF_SECONDS, 3 * failures))
                continue
            recheck_deferred = bool(state.get('wakeDeferred')) and not _goal_turn_active(state)
            status, result = wait_goal_events(client, 'codex', session, path, max_seconds=min(25, GOAL_WAIT_MAX_SECONDS), client_factory=goal_client, fresh=fresh or recheck_deferred)
            if result is not None and not result.get('draining') and not result.get('retryMissing'):
                fresh = False
                if recheck_deferred:
                    _update_watched_seat(path, state.get('goal'), wakeDeferred=False)
            if not (result or {}).get('seatMissing') and (result or {}).get('status') != 404 and (read_json(path, {}) or {}).get('pid') != os.getpid():
                return {}
            if (result or {}).get('superseded'):
                # A later duty of this session has the seat now (duty-start kept this watcher on for it): watch that.
                continue
            if status == 'ended':
                if not (result or {}).get('replaced') and (result or {}).get('goal', {}).get('state') in ('done', 'stopped', 'expired', 'closed'):
                    _finish_codex_turn(processing, processing_deadline)
                    processing = None
                _stop_codex_resume(fallback_process, '目标已结束')
                fallback_process = None
                if (result or {}).get('error'):
                    # Nobody is watching this process: what stopped it is said the next time a goal command is run.
                    message = t('cli.watch.stopped', error=result['error'])
                    goal_log(message)
                    goal_set_error(message, session)
                if (result or {}).get('status') != 404:
                    if state.get('duty'):
                        # A duty's seat leaves its mark first, and a later duty's seat is not this one's to take.
                        if not (result or {}).get('superseded'):
                            duty_seat_end(path, 'codex', session, duty_generation(state))
                    else:
                        remove_goal_state(path)
                return result or {}
            if status == 'timeout':
                continue
            next_cursor = int(result.get('cursor') or 0)
            if result.get('events'):
                ended = bool(result.get('ended'))
                goal_id = (result.get('goal') or {}).get('id')
                if ended and goal_id and state.get('goal') and goal_id != state['goal']:
                    with _goal_state_lock(path, strict=True):
                        latest = _read_json_unlocked(path) or {}
                        if latest.get('pid') == os.getpid() and latest.get('goal') == state['goal']:
                            path.unlink()
                    goal_log('结束事件属于其他目标，已忽略本次叫醒')
                    return {}
                ending_key = goal_id
                if ended and not goal_id:
                    ending_key = ending_event_key(result['events'])
                    if ending_key and ending_key == state.get('endingQueued'):
                        return {}
                pending = (next_cursor, ended, ending_key, state.get('takenAt'))
                pending_woken = duty_wake_record(result, state.get('takenAt')) if state.get('duty') else {}
    finally:
        _stop_codex_resume(fallback_process, '看门程序退出')
        _stop_codex_resume(processing, '看门程序退出')


def recover_paused_seat(target, session, goal_id, checked_wait=False):
    path = goal_state_path('codex', session)
    if not (read_json(path, {}) or {}).get('wakeFailed'):
        return
    with _goal_state_lock(path, strict=True):
        state = _read_json_unlocked(path) or {}
        if not state.get('wakeFailed') or (state.get('group'), state.get('goal'), state.get('session')) != (target, goal_id, session):
            return
        # The previous watcher may still be returning from its failure report.
        state.update(wakeFailed=False, pid=None, resumeAttempts=0, resumeAfter=0)
        if checked_wait:
            state['fallbackNotified'] = None
        _write_json_unlocked(path, state)
    try:
        launch_goal_watch(target, session, state.get('codex'))
    except (OSError, ValueError) as error:
        # Keep the successful goal response. Other hooks can retry the unpaused seat.
        goal_log('目标等待程序未启动：' + str(error))

def goal_command(client, args):
    if args.command == 'goal-watch':
        revive_codex_watchers(exclude_session=args.session)
        return goal_watch(client, args.target, args.session)
    # A Codex session's own goal-wait does not bring its own watcher back first: started now, the watcher would look
    # from before what this wait is about to take and wake this same, already awake session for it once more.
    # It is brought back below, after the take has moved the cursor.
    waiting_codex = None
    if args.command == 'goal-wait':
        try:
            waiting_codex = next((s for a, s in [agent_session()] if a == 'codex'), None)
        except ValueError:
            waiting_codex = None
    revive_codex_watchers(exclude_session=waiting_codex)
    agent, session = agent_session()
    target = getattr(args, 'target', None)
    duty_goal = None
    if args.command in ('goal', 'goal-wait') and (getattr(args, '_duty_entry', None) or duty_asked_for() or in_duty_session(include_ended=False)):
        seat = read_json(goal_state_path(agent, session), {}) or {}
        entry = getattr(args, '_duty_entry', None)
        if entry and duty_generation(seat) != tuple(entry):
            return {'_dutyOnly': True, '_dutyOutput': [DUTY_SUPERSEDED if seat.get('duty') else (duty_ended_note(agent, session) or DUTY_OVER_HERE)]}
        if not seat.get('duty') or not seat.get('group') or (target and target != seat['group']):
            raise ValueError(DUTY_REFUSAL)
        duty_goal = seat['group']
    if args.command == 'goal-start':
        binary = codex_binary() if agent == 'codex' else None
        if agent == 'codex' and not binary:
            raise ValueError(t('cli.goal.codexTooOld'))
        body = {'title': args.title, 'doneWhen': args.done_when, 'hours': args.hours,
                'agent': agent, 'session': session, 'requestId': os.urandom(16).hex()}
        invite = split_people(getattr(args, 'invite', ''))
        if invite:
            body['invite'] = invite
        if target == 'self':
            result = client.goal('/self', 'POST', body)
            group = result.get('group', {}).get('id')
        else:
            target = goal_target(client, target)
            result = client.goal(quote(target, safe='') + '/goal', 'POST', body)
            group = target
        state = {'group': group, 'goal': result.get('goal', {}).get('id'), 'agent': agent, 'session': session, 'role': 'lead', 'level': 'act', 'cursor': int(result.get('cursor') or 0), 'notified': int(result.get('cursor') or 0), 'waitPid': None, 'pid': None, 'codex': None, **({'cwd': os.getcwd()} if agent == 'codex' else {})}
        write_json(goal_state_path(agent, session), state)
        if agent == 'codex':
            try:
                state['pid'] = launch_goal_watch(group, session, binary)
                state['codex'] = binary
                write_json(goal_state_path(agent, session), state)
            except ValueError as error:
                goal_log(error)
                goal_set_error(error)
                result['watchWarning'] = str(error)
        result['next'] = goal_next(agent, 'lead', group)
        return result
    if args.command == 'goal-join':
        binary = codex_binary() if agent == 'codex' else None
        if agent == 'codex' and not binary:
            raise ValueError(t('cli.goal.codexTooOld'))
        target = goal_target(client, target)
        body = {'agent': agent, 'session': session}
        if getattr(args, 'take_over', False):
            body['takeOver'] = True
        if args.level is not None:
            body['level'] = args.level
        try:
            result = client.goal(quote(target, safe='') + '/goal/seats', 'POST', body)
        except RuntimeError as error:
            if body.get('takeOver') and _goal_http_status(error) == 400 and ('请求包含不支持的字段' in str(error) or getattr(error, 'code', None) == 'REQUEST_FIELDS_UNSUPPORTED'):
                raise ValueError(t('cli.goal.takeOverUnsupported')) from None
            raise
        state = {'group': target, 'goal': result.get('seat', {}).get('goalId'), 'agent': agent, 'session': session, 'role': 'seat', 'level': args.level, 'cursor': int(result.get('cursor') or 0), 'notified': int(result.get('cursor') or 0), 'waitPid': None, 'pid': None, 'codex': None, **({'cwd': os.getcwd()} if agent == 'codex' else {})}
        write_json(goal_state_path(agent, session), state)
        if agent == 'codex':
            try:
                recover_paused_seat(target, session, state['goal'])
                state['pid'] = launch_goal_watch(target, session, binary)
                state['codex'] = binary
                write_json(goal_state_path(agent, session), state)
            except ValueError as error:
                goal_log(error)
                goal_set_error(error)
                result['watchWarning'] = str(error)
        queued = int((result.get('seat') or {}).get('queued') or 0)
        result['next'] = goal_next(agent, 'seat', target, queued)
        if agent == 'antigravity' and not antigravity_hook_recent(session):
            result['next'] += t('cli.goal.agent.antigravityHookMissing')
        return result
    if args.command == 'goal-invite':
        target = goal_target(client, target)
        return client.goal(quote(target, safe='') + '/goal/invite', 'POST', {'names': split_people(args.names)})
    if args.command == 'goal-decline':
        target = goal_target(client, target)
        return client.goal(quote(target, safe='') + '/goal/decline', 'POST', {'reason': args.reason})
    if args.command == 'goal-level':
        target = goal_target(client, target)
        return client.goal(quote(target, safe='') + '/goal/seats/level', 'PATCH', {'level': args.level})
    if args.command == 'goal-wait':
        path = goal_state_path(agent, session)
        state = read_json(path, {}) or {}
        # A seat file without its group is a remnant (a turn written as the seat went): no seat.
        if not state.get('group'):
            # A duty that has ended in this session took its seat with it (duty_seat_end): said as such, not as a seat
            # that was never here. Its doorbell said so first, in an output a gated session cannot read.
            ended = duty_ended_note(agent, session)
            if ended:
                return {'_dutyOnly': True, '_dutyOutput': [ended]}
            raise ValueError(t('cli.goal.agent.noSeat'))
        entry = getattr(args, '_duty_entry', None)
        if entry and duty_generation(state) != tuple(entry):
            # It came in as a duty this session leads no more: nothing of the seat there now is waited for in its name.
            return {'_dutyOnly': True, '_dutyOutput': [DUTY_SUPERSEDED if state.get('duty') else (duty_ended_note(agent, session) or DUTY_OVER_HERE)]}
        target = duty_goal or goal_target(client, target)
        wait_timeout = args.timeout if args.timeout is not None else (DUTY_WAIT_MAX_SECONDS if state.get('duty') else GOAL_WAIT_MAX_SECONDS)
        # A duty seat of Claude or WorkBuddy waits in the background as a doorbell (DUTY_DOORBELL_AGENTS): it looks and
        # takes nothing; what is there is taken by goal-wait --timeout 0 in the foreground.
        doorbell = bool(state.get('duty')) and agent in DUTY_DOORBELL_AGENTS and wait_timeout > 0
        # This session's own watcher was left down at the start (see above). It comes back however this wait ends:
        # after the take on a normal return, so it looks from the new cursor and does not wake the session again for
        # what it just took; on an error or Ctrl-C from the cursor as it was, so nothing not yet taken is skipped
        # (what the service already handed out as taken is not announced again). A process killed outright runs no
        # finally: the next goal command or hook revives every seat whose watcher is gone.
        settled = False
        # A duty seat's wait writes only into that duty's seat: a later duty of this session may have written it since.
        generation = duty_generation(state)
        try:
            if wait_timeout > 0:
                duty_seat_update(path, generation, {'waitPid': os.getpid()})
            try:
                # The duty this wait is for is the one read above, checked before anything is asked (a later duty of this
                # session may write the seat in between).
                status, result = wait_goal_events(client, agent, session, path, max_seconds=wait_timeout,
                                                  client_factory=goal_client, initial_cursor=args.after, peek=doorbell,
                                                  generation=generation, doorbell=doorbell,
                                                  **({'duty_rewake': DUTY_REWAKE_SECONDS} if doorbell else {}))
            finally:
                if wait_timeout > 0:
                    with _goal_state_lock(path):
                        current = _read_json_unlocked(path) or {}
                        if current.get('waitPid') == os.getpid():
                            current['waitPid'] = None
                            _write_json_unlocked(path, current)
            result = result or {}
            if result.get('doorbellReplaced'):
                # A later doorbell of this duty waits in its place: this one goes, saying nothing of the duty, touching
                # nothing of the seat.
                settled = True
                return {'_dutyOnly': True, '_dutyOutput': [DUTY_DOORBELL_REPLACED]}
            if generation and not result.get('superseded'):
                # The answer came back after a later duty of this session wrote its seat: whatever it says is the
                # earlier duty's, and none of it is told or written (duty_wait_output says so).
                now_seat = read_json(path, {}) or {}
                if now_seat and duty_generation(now_seat) != generation:
                    status, result = 'ended', {'goal': {'state': 'closed'}, 'superseded': True}
            cursor = int(result.get('cursor') or state.get('cursor') or 0)
            over = status == 'ended' or bool(result.get('ended'))
            if doorbell:
                # Rung or not, nothing was taken: the cursor stays. A ring was noted where it was decided (wait_goal_events).
                pass
            elif not over and status in ('event', 'timeout') and result.get('cursor') is not None:
                duty_seat_update(path, generation, {'cursor': cursor, **({'takenAt': time.time_ns()} if status == 'event' else {})})
            if agent == 'codex' and not over and result.get('goal', {}).get('state') == 'running' and not result.get('draining'):
                recover_paused_seat(target, session, state.get('goal'), checked_wait=not result.get('scanMore'))
            # Over: the seat is removed below, there is nothing to watch.
            settled = over
        finally:
            if agent == 'codex' and not settled:
                try:
                    revive_codex_watchers()
                except Exception as error:
                    goal_log('目标等待程序未启动：' + str(error))
        if over and state.get('duty'):
            # The duty seat goes, whatever ended it, after the mark that keeps this session a duty session until its
            # person speaks again; both in one step, and only this duty's seat (duty_seat_end). A wait that only found
            # it gone may find so long after (a round is up to 25 seconds): by then the person may have spoken, and that
            # duty is not theirs to be held to again (unless_back). A wait a later duty replaced touches nothing.
            if not result.get('superseded'):
                duty_seat_end(path, agent, session, generation, gated=state.get('gated') is True,
                              wait_pid=os.getpid() if doorbell else None)
        elif over and result.get('status') != 404:
            remove_goal_state(path, (state.get('group'), state.get('goal')) if agent == 'codex' else None)
        if doorbell and not over:
            # The doorbell says only that there is something, never what: it has taken nothing, and a gated session
            # cannot read this anyway (duty_doorbell_hint). How it ended, when the duty is over, is said below as before.
            vault = agent_vault()
            said = (t('cli.duty.agent.doorbellRang', vault=vault, target=target) if status == 'event' else
                    t('cli.duty.agent.doorbellQuiet', vault=vault, target=target, hint=duty_doorbell_hint(target)))
            return {'_dutyOnly': True, '_dutyOutput': ([DUTY_UNGATED_WAIT] if state.get('gated') is False else []) + [said]}
        result.setdefault('cursor', cursor)
        result.pop('revision', None)   # the service's own bookkeeping, of no use to the agent
        result['role'] = result.get('role') or state.get('role')
        if result.get('events'):
            result['note'] = DUTY_COLLEAGUE_NOTE if state.get('duty') else COLLEAGUE_NOTE
        if status == 'ended' and result.get('error') and result.get('status') != 404:
            result['next'] = t('cli.goal.agent.waitStopped')
        elif over:
            result['next'] = t('cli.goal.agent.replaced') if result.get('replaced') else t('cli.goal.agent.ended')
        elif agent in ('claude', 'workbuddy'):
            result['next'] = (t('cli.duty.agent.doneThen', back=duty_back_text(target, path)) if state.get('duty') and agent in DUTY_DOORBELL_AGENTS else
                              t('cli.goal.agent.doneBackground', vault=agent_vault(), target=target))
        else:
            result['next'] = t('cli.goal.agent.doneEnd')
        if not over and result.get('events') and result.get('holding'):
            delivered = {event.get('messageId') for event in result['events'] if event.get('type') == 'task'}
            if any(item.get('messageId') not in delivered for item in result['holding']):
                result['next'] = (t('cli.goal.agent.holdingBackground', vault=agent_vault(), target=target)
                                  if agent in ('claude', 'workbuddy') else
                                  t('cli.goal.agent.holdingEnd'))
        if result.get('retryMissing'):
            result['next'] = t('cli.goal.agent.retryMissing')
        elif not over and result.get('scanLimit'):
            result['next'] = t('cli.goal.agent.scanMore', target=target)
        elif not over and not result.get('events'):
            if result.get('holding'):
                result['next'] = (t('cli.goal.agent.idleHoldingBackground', vault=agent_vault(), target=target)
                                  if agent in ('claude', 'workbuddy') else
                                  t('cli.goal.agent.idleHoldingEnd'))
            else:
                result['next'] = t('cli.goal.agent.nothingNew', next=result['next'])
        if state.get('duty'):
            # A duty seat: what came in for the owner is printed as text ahead of the JSON (see main), and the item
            # numbers are kept for the duty commands. A seat that has just been removed is not written again.
            plain = not over and not result.get('retryMissing') and not result.get('scanLimit')
            # 文字类附件的全文跟着这件事一起印出来，一次输出最多 DUTY_TEXT_PAGE 字，其余的
            # 说清用 duty <事项> --from 接着读。
            budget = DUTY_TEXT_PAGE
            attach_key = duty_key_headers(state)
            for event in result.get('events') or []:
                if isinstance(event, dict) and event.get('type') == 'duty':
                    budget -= duty_attach_texts(client, event, {'extra_headers': attach_key} if attach_key else {},
                                                state.get('gated') is True, 0, budget)
            for item in result.get('holding') or []:
                if isinstance(item, dict) and item.get('itemId'):
                    item['_gated'] = state.get('gated') is True
            result['_dutyOutput'], seen = duty_wait_output(result, agent, target, over, plain, ungated=state.get('gated') is False,
                                                           gated=state.get('gated') is True, seat_path=path)
            if not over:
                duty_remember_items(path, seen, generation)
        return result
    if args.command == 'goal':
        resolved = duty_goal or goal_target(client, target)
        path = quote(resolved, safe='') + '/goal'
        seat = (read_json(goal_state_path(agent, session), {}) or {}) if agent == 'codex' else {}
        if seat.get('wakeFailed') and seat.get('group') == resolved:
            result = client.goal(path, query={'seatSession': session})
            if 'ownsCodexSeat' not in result and (result.get('goal') or {}).get('state') == 'running':
                result['next'] = t('cli.goal.agent.seatUnconfirmed', group=resolved)
        else:
            result = client.goal(path)
        goal = result.get('goal') or {}
        if result.pop('ownsCodexSeat', False) is True and goal.get('state') == 'running':
            recover_paused_seat(resolved, session, goal.get('id'))
    elif args.command == 'goal-leave':
        target = goal_target(client, target)
        result = client.goal(quote(target, safe='') + '/goal/seats/leave', 'POST', {'agent': agent})
    elif args.command == 'goal-lead':
        binary = codex_binary() if agent == 'codex' else None
        if agent == 'codex' and not binary:
            raise ValueError(t('cli.goal.codexTooOld'))
        target = goal_target(client, target)
        result = client.goal(quote(target, safe='') + '/goal/lead', 'POST', {'agent': agent, 'session': session})
        state = {'group': target, 'goal': result.get('goal', {}).get('id'), 'agent': agent, 'session': session, 'role': 'lead', 'level': 'act', 'cursor': int(result.get('cursor') or 0), 'notified': int(result.get('cursor') or 0), 'waitPid': None, 'pid': None, 'codex': None, **({'cwd': os.getcwd()} if agent == 'codex' else {})}
        write_json(goal_state_path(agent, session), state)
        result['next'] = goal_next(agent, 'lead', target)
        if agent == 'codex':
            try:
                state['pid'] = launch_goal_watch(target, session, binary)
                state['codex'] = binary
                write_json(goal_state_path(agent, session), state)
            except ValueError as error:
                goal_log(error); goal_set_error(error); result['watchWarning'] = str(error)
        return result
    elif args.command == 'goal-close':
        target = goal_target(client, target)
        result = client.goal(quote(target, safe='') + '/goal/close', 'POST',
                             {'outcome': 'done' if args.done is not None else 'stopped',
                              'summary': args.done if args.done is not None else args.stop})
    elif args.command == 'goal-plan':
        target = goal_target(client, target)
        if not args.file and args.text is None and args.hours is None:
            raise ValueError(t('cli.goal.planNeedsInput'))
        body = {}
        if args.file:
            body['plan'] = Path(args.file).read_text(encoding='utf8')
        elif args.text is not None:
            body['plan'] = args.text
        if args.hours is not None:
            body['hours'] = args.hours
        result = client.goal(quote(target, safe='') + '/goal', 'PATCH', body)
    else:
        raise ValueError(t('cli.goal.invalidCommand'))
    if args.command in ('goal-leave', 'goal-close'):
        remove_goal_state(goal_state_path(agent, session))
    return result


class ContextClient:
    def __init__(self, config_path=None, project=None, *, access=None):
        self.opener = build_opener(NoRedirect())
        platform, self.credential, self.project_id, self.mode = access or resolve_access(config_path, project, self.opener)
        self.platform = platform
        self.base = platform + '/kb-projects/' + self.project_id + '/skill-api/context'

    def call(self, path, method='GET', body=None, query=None, timeout=120, upload=None, extra_headers=None):
        query = {k: v for k, v in (query or {}).items() if v is not None}
        url = self.base + '/' + path + ('?' + urlencode(query) if query else '')
        headers = agent_headers({'Authorization': 'Bearer ' + self.credential, 'Accept': 'application/json'})
        # Only what a caller names here, for this one request (a duty seat's key); no other request carries it.
        headers.update(extra_headers or {})
        data = None
        stream = None
        if upload is not None:
            # multipart: "meta" carries the JSON fields, "file" the raw bytes (no Base64, up to 500 MB).
            source = Path(upload)
            boundary = 'dazi' + os.urandom(12).hex()
            meta = json.dumps({**body, 'fileName': source.name}, ensure_ascii=False)
            head = (f'--{boundary}\r\nContent-Disposition: form-data; name="meta"\r\nContent-Type: application/json\r\n\r\n{meta}\r\n'
                    f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload{source.suffix.lower()}"\r\n'
                    'Content-Type: application/octet-stream\r\n\r\n').encode('utf-8')
            tail = f'\r\n--{boundary}--\r\n'.encode('ascii')
            stream = MultipartStream(head, source.open('rb'), tail)
            data = stream
            headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary
            headers['Content-Length'] = str(len(head) + source.stat().st_size + len(tail))
        elif body is not None:
            data = json.dumps(body, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        try:
            with self.opener.open(Request(url, data=data, headers=headers, method=method), timeout=timeout) as response:
                result = json.load(response)
        except HTTPError as error:
            detail = error.read().decode('utf-8', errors='replace').replace(self.credential, '[REDACTED]')
            # Whatever the answer says back, a header given here for this request (a duty seat's key) is not repeated.
            for secret in (extra_headers or {}).values():
                detail = detail.replace(str(secret), '[REDACTED]')
            if path.startswith('groups/') and path.endswith('/dissolve'):
                try:
                    payload = json.loads(detail)
                except ValueError:
                    payload = None
                if error.code == 404 and not (isinstance(payload, dict) and payload.get('code')):
                    raise RuntimeError(GROUP_DISSOLVE_UPGRADE) from None
                if isinstance(payload, dict) and payload.get('error'):
                    raise RuntimeError(payload['error']) from None
            if path == 'import' and error.code == 409:
                try:
                    payload = json.loads(detail)
                except ValueError:
                    payload = None
                if isinstance(payload, dict) and payload.get('code') == 'CONTEXT_CONFLICT':
                    raise ContextConflictError(t('cli.import.agent.conflict', detail=detail), payload) from None
            try:
                answered = json.loads(detail)
            except ValueError:
                answered = None
            answered = answered if isinstance(answered, dict) else {}
            reason = answered.get('error', detail)
            if path == 'import' and error.code == 400 and isinstance(reason, str) and '性质=原始' in reason:
                raise DaziHTTPError(reason, error.code, answered.get('code'), reason, answered) from None
            # The words keep "HTTP <status>" in either language: callers look for it there (`'HTTP 404' in str(error)`).
            raise DaziHTTPError(t('cli.client.requestFailed', status=error.code, detail=detail), error.code,
                                   answered.get('code'), answered.get('error'), answered) from None
        except (URLError, TimeoutError, OSError) as error:
            raise RuntimeError(t('cli.client.unreachable', reason=getattr(error, 'reason', error))) from None
        finally:
            if stream is not None:
                stream.close()
        if isinstance(result, dict) and result.get('error'):
            said = str(result['error']).replace(self.credential, '[REDACTED]')
            for secret in (extra_headers or {}).values():
                said = said.replace(str(secret), '[REDACTED]')
            raise RuntimeError(said)
        return result

    def message_file_limits(self):
        try:
            result = self.call('messages/files/limits')
        except RuntimeError as error:
            if 'HTTP 404' not in str(error):
                raise
            return {'maxBytes': 50 * 1024 * 1024, 'singleMaxBytes': 50 * 1024 * 1024, 'largeUploads': False}
        return {
            'maxBytes': int(result.get('maxBytes', 50 * 1024 * 1024)),
            'singleMaxBytes': int(result.get('singleMaxBytes', 50 * 1024 * 1024)),
            # Above largeFrom a file goes up as a large upload; how (straight to object storage, or through the server
            # onto its disk) is in the answer to starting one (upload_large).
            'largeUploads': bool(result.get('largeUploads', False)),
            'largeFrom': int(result.get('largeFrom', 20 * 1024 * 1024)),
            # Only where the server keeps object storage: an import's original above this goes there first.
            'importDirectFrom': int(result.get('importDirectFrom', 0)),
        }

    def upload_large(self, path, progress=None):
        """Sends a large local file for a message the way Dazi says when it is started: straight to object storage
        ('direct') or to Dazi itself in chunks ('relay'). The kept file comes back."""
        source = Path(path)
        started = self.call('messages/files/uploads', 'POST', {'fileName': source.name, 'size': source.stat().st_size}, timeout=300)
        transport = started.get('transport') if isinstance(started, dict) else None
        if transport == 'direct':
            return self.upload_direct(path, 'message', progress, started=started)
        if transport == 'relay':
            return self.keep_message_file_chunked(path, progress, started=started)
        raise RuntimeError(t('cli.upload.unknownTransport'))

    def upload_direct(self, path, purpose='message', progress=None, started=None):
        """Sends a local file straight to object storage: Dazi signs one address per part and the bytes go there from here,
        three parts at a time, never through Dazi. Each part goes with the method and headers Dazi gave for it. For a
        message the kept file comes back; for an import, what names it in import (the upload is finished there)."""
        source = Path(path)
        source_stat = source.stat()
        size, mtime = source_stat.st_size, source_stat.st_mtime_ns
        if started is None:
            started = self.call('files/direct-uploads', 'POST', {'fileName': source.name, 'size': size, 'purpose': purpose}, timeout=120)
        if not isinstance(started, dict) or started.get('transport') != 'direct':
            raise RuntimeError(t('cli.upload.unknownTransport'))
        ticket = started['ticket']
        part_bytes = int(started['partBytes'])
        # The bucket checks each part against its MD5 where Dazi says it does, and refuses one that arrived damaged.
        with_md5 = started.get('partChecksum') == 'content-md5'
        sign_checksum = with_md5 and started.get('signPartChecksum')
        parts = {int(part['partNumber']): part for part in started['parts']}
        # Nothing of ours goes to the bucket: no credential, no agent name; the signed address is all it needs.
        bucket = build_opener()
        lock, sent = threading.Lock(), [0]
        scale = float(os.environ.get('DAZI_RETRY_SCALE', '1'))

        def resign(numbers):
            for part in self.call('files/direct-uploads/parts', 'POST', {'ticket': ticket, 'parts': list(numbers)}, timeout=60)['parts']:
                parts[int(part['partNumber'])] = part

        def send(number):
            failures = 0
            while True:
                with source.open('rb') as handle:
                    handle.seek((number - 1) * part_bytes)
                    piece = handle.read(min(part_bytes, size - (number - 1) * part_bytes))
                expired = False
                checksum = base64.b64encode(hashlib.md5(piece).digest()).decode('ascii') if with_md5 else None
                if sign_checksum and parts[number].get('headers', {}).get('Content-MD5') != checksum:
                    resign([{'partNumber': number, 'contentMD5': checksum}])
                part = parts[number]
                headers = dict(part.get('headers') or {})
                headers.setdefault('Content-Type', 'application/octet-stream')
                if with_md5:
                    headers['Content-MD5'] = checksum
                try:
                    with bucket.open(Request(part['url'], data=piece, headers=headers, method=part.get('method') or 'PUT'), timeout=300) as response:
                        response.read()
                    with lock:
                        sent[0] += len(piece)
                        if progress:
                            progress(min(sent[0], size), size)
                    return
                except HTTPError as error:
                    body = error.read()
                    # BadDigest: the part arrived damaged on the way, and goes again.
                    if error.code in (400, 404, 413) and b'BadDigest' not in body:
                        raise RuntimeError(t('cli.upload.refusedByStorage', status=error.code, name=source.name)) from None
                    expired = error.code == 403
                except (URLError, TimeoutError, ConnectionError, http.client.HTTPException, OSError):
                    pass
                failures += 1
                if failures >= 5:
                    raise RuntimeError(t('cli.upload.partFailed', name=source.name)) from None
                time.sleep(RETRY_DELAYS[failures - 1] * scale)
                if expired:
                    resign([{'partNumber': number, 'contentMD5': checksum} if sign_checksum else number])

        def send_all(numbers):
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=max(1, min(3, len(numbers)))) as pool:
                for future in [pool.submit(send, number) for number in numbers]:
                    future.result()

        try:
            send_all(sorted(parts))
            try:
                current = source.stat()
            except OSError:
                raise RuntimeError(t('cli.upload.changed', name=source.name)) from None
            if current.st_size != size or current.st_mtime_ns != mtime:
                raise RuntimeError(t('cli.upload.changed', name=source.name))
            if purpose == 'import':
                return {'upload': ticket}
            failures = rounds = 0
            while True:
                try:
                    result = self._raw_request('files/direct-uploads/complete', 'POST', data=json.dumps({'ticket': ticket}).encode('utf-8'), timeout=300, content_type='application/json')
                except ConnectionError:
                    result = {'_status': 0}
                status = result.get('_status') if isinstance(result, dict) else None
                if not status and isinstance(result, dict) and result.get('fileId'):
                    return result
                missing = result.get('missing') if isinstance(result, dict) else None
                if status == 409 and isinstance(missing, list) and missing and rounds < 3:
                    # Parts the bucket did not keep after all: signed again and sent again.
                    rounds += 1
                    resign(missing)
                    send_all(sorted(int(number) for number in missing))
                    continue
                if status in (400, 401, 403, 404, 409, 413, 422, 429):
                    raise RuntimeError(str(result.get('error') or f'HTTP {status}'))
                failures += 1
                if failures >= 5:
                    raise RuntimeError(str(result.get('error') or t('cli.upload.completeFailed')) if isinstance(result, dict) else t('cli.upload.completeFailed'))
                time.sleep(RETRY_DELAYS[failures - 1] * scale)
        except Exception:
            try:
                self.call('files/direct-uploads/abort', 'POST', {'ticket': ticket}, timeout=30)
            except Exception:
                pass
            raise

    def _raw_request(self, path, method='POST', data=None, query=None, timeout=300, content_type='application/octet-stream'):
        query = {k: v for k, v in (query or {}).items() if v is not None}
        url = self.base + '/' + path + ('?' + urlencode(query) if query else '')
        headers = agent_headers({'Authorization': 'Bearer ' + self.credential, 'Accept': 'application/json'})
        if data is not None:
            headers['Content-Type'] = content_type
            if hasattr(data, '__len__'):
                headers['Content-Length'] = str(len(data))
        try:
            with self.opener.open(Request(url, data=data, headers=headers, method=method), timeout=timeout) as response:
                return json.load(response)
        except HTTPError as error:
            detail = error.read().decode('utf-8', errors='replace').replace(self.credential, '[REDACTED]')
            try:
                payload = json.loads(detail)
            except ValueError:
                payload = None
            if isinstance(payload, dict):
                payload['_status'] = error.code
                return payload
            return {'error': detail, '_status': error.code}
        except (URLError, TimeoutError, OSError) as error:
            raise ConnectionError(str(getattr(error, 'reason', error))) from None

    def keep_message_file_chunked(self, path, progress=None, started=None):
        """Sends a large local file to Dazi itself in chunks, each from the offset it got to: where the server keeps no
        object storage. Every address of the upload is under the uploadPath its start answered with."""
        source = Path(path)
        source_stat = source.stat()
        size = source_stat.st_size
        source_mtime_ns = source_stat.st_mtime_ns
        if started is None:
            started = self.call('messages/files/uploads', 'POST', {'fileName': source.name, 'size': size}, timeout=300)
        upload_path = str(started.get('uploadPath') or f'messages/files/uploads/{quote(str(started["uploadId"]), safe="")}')
        offset = int(started.get('offset', 0))
        chunk_bytes = int(started.get('chunkBytes') or 8 * 1024 * 1024)
        failures = 0
        backfill_rounds = 0
        try:
            def send_chunks(handle):
                nonlocal offset, failures
                while offset < size:
                    handle.seek(offset)
                    piece = handle.read(chunk_bytes)
                    try:
                        result = self._raw_request(f'{upload_path}/chunks', query={'offset': offset}, data=piece)
                        status = result.get('_status') if isinstance(result, dict) else None
                        if status in (400, 401, 403, 404, 413, 429):
                            raise RuntimeError(str(result.get('error') or f'HTTP {status}'))
                        if status or not isinstance(result, dict) or 'offset' not in result:
                            raise ConnectionError(str(result.get('error') if isinstance(result, dict) else result))
                        offset = int(result['offset'])
                        failures = 0
                        if progress:
                            progress(offset, size)
                    except RuntimeError:
                        raise
                    except Exception:
                        failures += 1
                        if failures >= 5:
                            raise RuntimeError(t('cli.upload.partFailed', name=source.name)) from None
                        time.sleep(RETRY_DELAYS[failures - 1] * float(os.environ.get('DAZI_RETRY_SCALE', '1')))
                        try:
                            state = self.call(upload_path)
                            offset = int(state.get('offset', offset))
                        except Exception:
                            pass

            with source.open('rb') as handle:
                send_chunks(handle)
            try:
                current_stat = source.stat()
            except OSError:
                raise RuntimeError(t('cli.upload.changed', name=source.name)) from None
            if current_stat.st_size != size or current_stat.st_mtime_ns != source_mtime_ns:
                raise RuntimeError(t('cli.upload.changed', name=source.name))
            digest = hashlib.sha256()
            with source.open('rb') as handle:
                while data := handle.read(1024 * 1024):
                    digest.update(data)
            checksum = digest.hexdigest()
            complete_failures = 0
            while True:
                try:
                    complete_body = {'sha256': checksum} if started.get('sha256') else {}
                    result = self._raw_request(f'{upload_path}/complete', 'POST', data=json.dumps(complete_body).encode('utf-8'), timeout=300, content_type='application/json')
                except Exception as error:
                    complete_failures += 1
                    if complete_failures >= 5:
                        raise
                    time.sleep(RETRY_DELAYS[complete_failures - 1] * float(os.environ.get('DAZI_RETRY_SCALE', '1')))
                    try:
                        state = self.call(upload_path)
                        if state.get('done'):
                            return state['done']
                    except Exception:
                        pass
                    continue
                status = result.get('_status') if isinstance(result, dict) else None
                if not status and isinstance(result, dict) and result.get('fileId'):
                    return result
                if status == 409:
                    reported = result.get('offset') if isinstance(result, dict) else None
                    try:
                        reported = int(reported)
                    except (TypeError, ValueError):
                        reported = None
                    if reported is not None and reported < size:
                        backfill_rounds += 1
                        if backfill_rounds > 3:
                            raise RuntimeError(str(result.get('error') or t('cli.upload.completeFailed')))
                        offset = max(0, reported)
                        failures = 0
                        with source.open('rb') as handle:
                            send_chunks(handle)
                        continue
                    if reported != size:
                        raise RuntimeError(str(result.get('error') or t('cli.upload.completeFailed')))
                    complete_failures += 1
                    if complete_failures >= 5:
                        raise RuntimeError(str(result.get('error') or t('cli.upload.completeFailed')))
                    time.sleep(RETRY_DELAYS[complete_failures - 1] * float(os.environ.get('DAZI_RETRY_SCALE', '1')))
                    try:
                        state = self.call(upload_path)
                        if state.get('done'):
                            return state['done']
                    except Exception:
                        pass
                    continue
                elif status in (400, 401, 403, 404, 413, 422, 429):
                    raise RuntimeError(str(result.get('error') or f'HTTP {status}'))
                else:
                    error = RuntimeError(str(result.get('error') if isinstance(result, dict) else result))
                    complete_failures += 1
                    if complete_failures >= 5:
                        raise error
                    time.sleep(RETRY_DELAYS[complete_failures - 1] * float(os.environ.get('DAZI_RETRY_SCALE', '1')))
                    try:
                        state = self.call(upload_path)
                    except Exception:
                        continue
                    if state.get('done'):
                        return state['done']
        except Exception:
            try:
                self.call(f'{upload_path}/abort', 'POST', {}, timeout=30)
            except Exception:
                pass
            raise

    def search(self, query, tags=(), limit=10, company=True, parent=True):
        for tag in tags:
            if tag.count('=') != 1 or ',' in tag or not all(part.strip() for part in tag.split('=')):
                raise ValueError(t('cli.client.tagFormat', tag=tag))
        body = {'query': query, 'tags': list(tags), 'limit': limit, 'company': company}
        if parent:
            return self.call('search', 'POST', body)
        # parent=False keeps to this project. A server from before projects had parents does not know the field, and
        # has no parent to search either: asked again without it. Such a server says so in Chinese words; a newer one
        # refusing a field says it with a code, in any language.
        try:
            return self.call('search', 'POST', {**body, 'parent': False})
        except RuntimeError as error:
            if getattr(error, 'code', None) != 'REQUEST_FIELDS_UNSUPPORTED' and '不支持的字段' not in str(error):
                raise
            return self.call('search', 'POST', body)

    def project_parent(self, project):
        return self.call('project-parent', query={'project': project})

    def set_project_parent(self, project, parent, reason=None):
        return self.call('project-parent', 'POST', {'project': project, 'parent': parent, 'reason': reason or ''})

    def clear_project_parent(self, project):
        return self.call('project-parent/clear', 'POST', {'project': project})

    def project_parent_requests(self, status='pending'):
        return self.call('project-parent/requests', query={'status': status})

    def decide_project_parent(self, request_id, action, reason=None):
        return self.call('project-parent/requests/' + quote(request_id, safe='') + '/' + action, 'POST', {'reason': reason} if action == 'reject' and reason else {})

    def browse(self, uri=None):
        return self.call('browse', query={'uri': uri})

    def read(self, uri, offset=0, limit=-1):
        return self.call('read', query={'uri': uri, 'offset': offset, 'limit': limit})

    def classify(self, uri, kind):
        return self.call('classify', 'POST', {'uri': uri, 'kind': kind})

    def mine(self):
        return self.call('mine')

    def delete(self, uri):
        return self.call('delete', 'POST', {'uri': uri})

    def send_message(self, to, body=None, attach=(), agent=None, from_agent=None, files=(), kind=None, departments=(), shared=False, request_id=None, card=None, from_session=None, reply_to=None):
        payload = {**({'shared': True} if shared else {}), **({'requestId': request_id or os.urandom(16).hex()} if shared or request_id else {}), **({'to': to} if to else {}), 'attach': list(attach),
                   **({'files': list(files)} if files else {}), **({'agent': agent} if agent else {}), **({'fromAgent': from_agent} if from_agent else {}),
                   **({'kind': kind} if kind else {}), **({'departments': list(departments)} if departments else {})}
        payload.update(outgoing_origin(from_agent, from_session))
        if reply_to:
            payload['replyToId'] = reply_to
        if card is None:
            payload['body'] = body or ''
        else:
            payload['card'] = card
        return record_sent_origin(self.call('messages', 'POST', payload), payload)

    def forward_preview(self, message_id, source_type=None, group_id=None, target_type=None, to=None, target_group_id=None):
        payload = {'messageId': str(message_id)}
        if source_type:
            payload['sourceType'] = source_type
        if group_id:
            payload['groupId'] = group_id
        if target_type:
            payload['targetType'] = target_type
        if to:
            payload['to'] = to
        if target_group_id:
            payload['targetGroupId'] = target_group_id
        return self.call('messages/forward/preview', 'POST', payload)

    def forward_message(self, message_id, target_type, to=None, target_group_id=None, source_type=None, group_id=None,
                        note=None, skip_unavailable=False, skip_keys=None, request_id=None, from_agent=None, from_session=None):
        payload = {'messageId': str(message_id), 'targetType': target_type}
        if source_type:
            payload['sourceType'] = source_type
        if group_id:
            payload['groupId'] = group_id
        if to:
            payload['to'] = to
        if target_group_id:
            payload['targetGroupId'] = target_group_id
        if note is not None and str(note).strip():
            payload['note'] = str(note).strip()
        if skip_unavailable:
            payload['skipUnavailable'] = True
        if skip_keys is not None:
            payload['skipKeys'] = [str(k) for k in skip_keys if str(k).strip()]
        if request_id:
            payload['requestId'] = request_id
        if from_agent:
            payload['fromAgent'] = from_agent
        payload.update(outgoing_origin(from_agent, from_session))
        return self.call('messages/forward', 'POST', payload)

    def keep_message_file(self, path):
        """A local file for a message: kept as it is, at once; the message names it by the returned fileId."""
        return self.call('messages/files', 'POST', {}, timeout=900, upload=path)

    def messages(self, sent=False, unread=False, open_only=False, limit=None, peer=None, find=None, both=False):
        return self.call('messages', query={'box': 'sent' if sent else 'all' if both else 'inbox', 'unread': '1' if unread else '0', 'open': '1' if open_only else None, 'limit': limit, 'with': peer, 'q': find})

    def open_message(self, message_id):
        return self.call('messages/' + quote(str(message_id), safe='') + '/read', 'POST', {})

    def working_message(self, message_id, note=None, waiting=None, wait_ref=None, *, clear=False):
        body = {'clear': True} if clear else {'note': note or ''}
        if waiting is not None:
            body['waiting'] = waiting
        if wait_ref is not None:
            body['waitRef'] = wait_ref
        return self.call('messages/' + quote(str(message_id), safe='') + '/working', 'POST', body)

    def dismiss_message(self, message_id):
        return self.call('messages/' + quote(str(message_id), safe='') + '/dismiss', 'POST', {})

    def close_message(self, message_id):
        return self.call('messages/' + quote(str(message_id), safe='') + '/close', 'POST', {})

    def report_message(self, message_id, outcome, note=None, attach=(), files=()):
        return self.call('messages/' + quote(str(message_id), safe='') + '/outcome', 'POST', {'outcome': outcome, 'note': note or '', **({'attach': list(attach)} if attach else {}), **({'files': list(files)} if files else {})})

    def tasks(self, open_only=False, limit=None):
        return self.call('messages/tasks', query={'open': '1' if open_only else None, 'limit': limit})

    def task(self, task_id):
        return self.call('messages/tasks/' + quote(str(task_id), safe=''))

    def _decision_call(self, path, method='GET', body=None):
        """A decision request, its refusal said in the server's own words. A server without decisions (an older one
        answers 404 with no code) or with them switched off for this person raises DecisionUnavailable."""
        try:
            return self.call(path, method, body)
        except DaziHTTPError as error:
            # What the answer said is kept on the error (its status, code and words): read from there, not from the
            # message, whose words follow the language.
            if (error.status == 503 and error.code == 'DECISION_UNAVAILABLE') or (error.status == 404 and not error.code):
                raise DecisionUnavailable(DECISION_FALLBACK) from None
            if error.reason:
                raise RuntimeError(error.reason) from None
            raise

    def decision_start(self, question, options, to=None, group=None, multi=False, due=None, detail=None, request_id=None):
        body = {'question': question, 'options': options, 'multi': bool(multi), 'requestId': request_id or os.urandom(16).hex()}
        if to:
            body['to'] = list(to)
        if group:
            body['group'] = group
        if due:
            body['dueAt'] = parse_decision_due(due)
        if detail:
            body['detail'] = detail
        sender = sending_agent()
        if sender:
            body['fromAgent'] = sender
        return self._decision_call('decisions', 'POST', body)

    def decide(self, decision_id, choices, reason=None):
        body = {'choices': list(choices), 'reason': reason or ''}
        sender = sending_agent()
        if sender:
            body['fromAgent'] = sender
        return self._decision_call('decisions/' + quote(str(decision_id), safe='') + '/vote', 'POST', body)

    def decision(self, decision_id):
        return self._decision_call('decisions/' + quote(str(decision_id), safe=''))

    def decisions(self):
        # A server with decisions switched off for this person answers the list all the same, saying so in `available`.
        listing = self._decision_call('decisions')
        if isinstance(listing, dict) and listing.get('available') is False:
            raise DecisionUnavailable(DECISION_FALLBACK)
        return listing

    def decision_close(self, decision_id, conclusion=None):
        return self._decision_call('decisions/' + quote(str(decision_id), safe='') + '/close', 'POST', {'conclusion': conclusion} if conclusion else {})

    def decision_nudge(self, decision_id):
        return self._decision_call('decisions/' + quote(str(decision_id), safe='') + '/nudge', 'POST', {})

    def delete_message(self, message_id):
        return self.call('messages/' + quote(str(message_id), safe='') + '/delete', 'POST', {})

    def download(self, file_id, out_dir='.', message_id=None, duty=None):
        """Saves the original of a pushed file (its ID is in the entry's text, or on a message) and returns where it went."""
        url = self.base + (f'/messages/{quote(str(message_id), safe="")}/files/' if message_id else '/files/') + quote(str(file_id), safe='')
        if duty:
            url = self.base + '/duty/items/by-message/' + quote(message_id, safe='') + '/files/' + quote(file_id, safe='')
            if duty.get('query'):
                url += '?' + urlencode(duty['query'])
        target = None
        part = None
        total = None
        failures = 0
        # A file kept in object storage comes from there: Dazi answers with an address signed for it alone (X-Dazi-Link),
        # fetched with nothing of ours along. When that address runs out, Dazi is asked again; what came already stays.
        link = None
        bucket = build_opener()
        def destination(name):
            name = Path(name).name or str(file_id)
            reserved = getattr(os.path, 'isreserved', None)
            if duty and (name.endswith(('.', ' ')) or ':' in name or
                         os.name == 'nt' and (reserved(name) if reserved else PureWindowsPath(name).is_reserved())):
                raise ValueError(t('cli.duty.files.filename'))
            return Path(out_dir) / name
        # Only what this run wrote is taken up again. A .part found on the disk is from an earlier run: maybe of another
        # file of this name, or an older one, and the rest of this file after it would make one of the right size with
        # the wrong start. So the first bytes of a run are written from the beginning.
        written = False
        while True:
            existing = part.stat().st_size if written and part.exists() else 0
            headers = {} if link else agent_headers({'Authorization': 'Bearer ' + self.credential, 'X-Dazi-Link': '1'})
            if duty and not link:
                headers.update(duty['extra_headers'])
            if existing:
                headers['Range'] = f'bytes={existing}-'
            request = Request(link['url'] if link else url, headers=headers)
            try:
                with (bucket if link else self.opener).open(request, timeout=900) as response:
                    if not link and response.headers.get('X-Dazi-File-Link') == '1':
                        link = json.load(response)
                        if target is None:
                            target = destination(str(link.get('name') or file_id))
                            part = Path(str(target) + '.part')
                        continue
                    if target is None:
                        disposition = response.headers.get('Content-Disposition', '')
                        match = re.search(r"filename\*=UTF-8''([^;]+)", disposition)
                        target = destination(unquote(match.group(1)) if match else str(file_id))
                        part = Path(str(target) + '.part')
                    if response.status == 200 and existing:
                        existing = 0
                    mode = 'ab' if response.status == 206 and existing else 'wb'
                    content_range = response.headers.get('Content-Range', '')
                    match = re.search(r'/([0-9]+)$', content_range)
                    if match:
                        total = int(match.group(1))
                    elif response.headers.get('Content-Length'):
                        total = existing + int(response.headers['Content-Length'])
                    with open(part, mode) as out:
                        written = True
                        while chunk := response.read(1024 * 1024):
                            out.write(chunk)
                # A connection closed halfway reads as an early end, not an error (http.client): fewer bytes than
                # announced is an interruption and is taken up again from there; more is something else.
                if total is not None and part.stat().st_size < total:
                    raise ConnectionError(t('cli.download.interrupted', got=part.stat().st_size, total=total))
                if total is not None and part.stat().st_size != total:
                    raise RuntimeError(t('cli.download.sizeMismatch', expected=total, actual=part.stat().st_size))
                part.replace(target)
                break
            except HTTPError as error:
                detail = error.read().decode('utf-8', errors='replace').replace(self.credential, '[REDACTED]')
                if duty:
                    for secret in duty['extra_headers'].values():
                        detail = detail.replace(secret, '[REDACTED]')
                if link and error.code == 403:
                    # The signed address ran out (or the clock is off): ask Dazi for a fresh one, a few times at most.
                    link = None
                    failures += 1
                    if failures >= 5:
                        raise RuntimeError(t('cli.download.linkRefused')) from None
                    continue
                if link:
                    raise RuntimeError(t('cli.download.storageFailed', status=error.code)) from None
                raise RuntimeError(t('cli.client.requestFailed', status=error.code, detail=detail)) from None
            except (URLError, TimeoutError, ConnectionError, http.client.IncompleteRead, OSError) as error:
                failures += 1
                if failures >= 5:
                    raise RuntimeError(t('cli.download.failed', reason=getattr(error, 'reason', error))) from None
                time.sleep(RETRY_DELAYS[failures - 1] * float(os.environ.get('DAZI_RETRY_SCALE', '1')))
        return {'id': file_id, 'path': str(target.resolve()), 'size': target.stat().st_size}

    def taxonomy(self):
        return self.call('taxonomy')

    def move(self, uri, directory, title=None):
        body = {'uri': uri, 'directory': directory}
        if title is not None:
            body['title'] = title
        return self.call('move', 'POST', body, timeout=360)

    def capabilities(self):
        return self.call('capabilities', timeout=15)

    def goal(self, path='', method='GET', body=None, query=None, timeout=30, extra_headers=None):
        # '/self' and '/mine' are not about one group; everything else hangs off a group.
        return self.call(('goals' + path if path.startswith('/') else 'groups/' + path), method, body, query=query, timeout=timeout,
                         **({'extra_headers': extra_headers} if extra_headers else {}))

    def submit_diagnostic(self, note, client, to=None):
        # The log goes to the one person named; the server knows who can take one and says so when the name does not fit.
        return self.call('reports', 'POST', {'note': note, 'client': client, **({'to': to} if to else {})})

    def list_diagnostics(self, user=None, limit=None):
        return self.call('reports', query={'user': user, 'limit': limit})

    def get_diagnostic(self, report_id):
        return self.call('reports/' + quote(str(report_id), safe=''))

    def call_plugin(self, plugin, tool, arguments):
        if not re.fullmatch(r'[a-z][a-z0-9]*(?:-[a-z0-9]+)*', plugin) or not re.fullmatch(r'[a-z][a-z0-9_]*', tool):
            raise ValueError(t('cli.plugin.invalidName'))
        return self.call(f'tools/{plugin}/{tool}', 'POST', arguments, timeout=900 if (plugin, tool) == ('vault-docs', 'import') else 120)

    def resolve(self, text):
        return self.call('resolve', 'POST', {'text': text})

    def shares(self):
        return self.call('shares')

    def promote(self, uri, target, department=None, note=None, user=None):
        body = {'uri': uri, 'target': target}
        if department:
            body['department'] = department
        if user:
            body['user'] = user
        if note:
            body['note'] = note
        return self.call('promote', 'POST', body)

    def directory(self):
        return self.call('directory')

    def agent(self, changes=None):
        return self.call('agent', 'PUT', changes) if changes else self.call('agent')

    def agents(self):
        return self.call('agents')

    def request_access(self, project, reason=None):
        return self.call('access-requests', 'POST', {'project': project, 'reason': reason or ''})

    def set_listing(self, visibility):
        return self.call('listing', 'POST', {'visibility': visibility})

    def import_content(self, title, content, type, author, kind=None, tags=None, confirm_conflicts=False, file=None, request_id=None, upload=None, directory=None, summary=None):
        body = {'title': title, 'type': type, 'author': author, 'confirmConflicts': confirm_conflicts}
        if directory:
            body['directory'] = directory
        if request_id:
            body['requestId'] = request_id
        if file is not None:
            body['file'] = file  # {'name', 'contentBase64'}; Dazi keeps the original and converts documents to text
        if content is not None:
            body['content'] = content
        if summary is not None:
            body['summary'] = summary
        if kind is not None:
            body['kind'] = kind
        if tags is not None:
            body['tags'] = tags
        # A file too large to be read for its text goes to object storage first, and import names it there. Below that
        # size, or where the server keeps no such storage, it goes up with the import as before.
        if upload is not None and file is None and Path(upload).stat().st_size > 5 * 1024 * 1024:
            # Asked only to choose the way. Refused as this person (401 not signed in, 403 no rights here), they are told
            # so: sending the whole file would only be refused the same way. Should asking fail in any other way (a
            # gateway's error page, a timeout, an answer that is not JSON), the file goes up with the import as it always
            # did: a server with object storage passes it on there itself.
            try:
                limits = self.message_file_limits()
            except DaziHTTPError as error:
                if error.status in (401, 403):
                    raise
                limits = {}
            except Exception:
                limits = {}
            size = Path(upload).stat().st_size
            if limits.get('importDirectFrom', 0) > 0 and size > limits['importDirectFrom']:
                digest = hashlib.sha256()
                with Path(upload).open('rb') as handle:
                    while data := handle.read(1024 * 1024):
                        digest.update(data)
                last = [0]

                def report(done, total):
                    step = min(100, done * 100 // total) // 10 if total else 10
                    if step > last[0]:
                        last[0] = step
                        print(t('cli.upload.progress', percent=step * 10, done=f'{done / 1048576:.0f}', total=f'{total / 1048576:.0f}', name=Path(upload).name), file=sys.stderr, flush=True)
                ticket = self.upload_direct(upload, 'import', report)['upload']
                body['file'] = {'upload': ticket, 'sha256': digest.hexdigest()}
                # Once Dazi has answered, whatever it said (stored, answered from an earlier push, refused), this upload
                # has had its turn and is called off, so its parts do not wait in the bucket; one Dazi has put together
                # already stays as it is. With no answer (the connection lost, a timeout) it may still be in use there,
                # and is left alone.
                try:
                    result = self.call('import', 'POST', body, timeout=900)
                except (DaziHTTPError, ContextConflictError):
                    self.abort_upload(ticket)
                    raise
                self.abort_upload(ticket)
                return result
        return self.call('import', 'POST', body, timeout=1800 if upload else 900, upload=upload)

    def abort_upload(self, ticket):
        """Calls off an upload to object storage; one already put together, or gone, stays as it is."""
        try:
            self.call('files/direct-uploads/abort', 'POST', {'ticket': ticket}, timeout=30)
        except Exception:
            pass


def login(url=None, label=None, open_browser=True, config_path=None, out=sys.stderr):
    """Signing in to Dazi through a device code: works on remote machines too, since any device can approve."""
    opener = build_opener(NoRedirect())
    package = load_package_config(config_path)
    platform = platform_url(url or os.environ.get('DAZI_URL') or load_credentials().get('platformApiBaseUrl') or package.get('platformApiBaseUrl'),
                            t('cli.login.urlHint'))
    status, device = http_json(opener, platform + '/auth/device', 'POST', {'label': label or t('cli.login.defaultLabel')})
    if status != 201:
        raise RuntimeError(device.get('error') or t('cli.login.startFailed', status=status))
    print(t('cli.login.openLink'), file=out)
    print('  ' + device['verificationUri'], file=out)
    print(t('cli.login.code', code=device['userCode']), file=out)
    if open_browser:
        try:
            import webbrowser
            webbrowser.open(device['verificationUri'])
        except Exception:  # noqa: BLE001 - a browser is a convenience only
            pass
    # Out now, not when the login ends: piped to an agent (start prints to stdout), the link and code are what it waits on.
    print(t('cli.login.waiting'), file=out, flush=True)
    deadline, interval = time.monotonic() + int(device.get('expiresIn', 600)), max(1, int(device.get('interval', 3)))
    while time.monotonic() < deadline:
        time.sleep(interval)
        status, result = http_json(opener, platform + '/auth/device/token', 'POST', {'deviceCode': device['deviceCode']}, secret=device['deviceCode'])
        state = result.get('status')
        if state == 'slow_down':
            interval += 1
            continue
        if state == 'pending':
            continue
        if status == 200 and state == 'approved':
            projects = result.get('projects') or []
            saved = {'platformApiBaseUrl': platform, 'token': result['token'], 'user': result.get('user')}
            if len(projects) == 1:
                saved['defaultProject'] = projects[0]['id']
            save_credentials(saved)
            account_language(opener, platform, result['token'], result.get('locale'))
            return {'user': result.get('user'), 'projects': projects, 'credentials': str(credentials_path())}
        raise RuntimeError(t('cli.login.codeExpired') if state in ('expired', 'consumed') else (result.get('error') or t('cli.login.failed', status=status)))
    raise RuntimeError(t('cli.login.timedOut'))


def auth_me(opener, platform, token, deadline=None):
    url = platform + '/auth/me'
    if deadline is not None:
        return duty_check_request(deadline, http_json, opener, url, token=token)
    return http_json(opener, url, token=token, timeout=30)


def personal_session(config_path=None, deadline=None):
    saved = load_credentials()
    env_token = os.environ.get('DAZI_TOKEN')
    token = env_token or saved.get('token')
    if not token:
        raise ValueError(t('cli.login.notSignedIn'))
    platform = platform_url((os.environ.get('DAZI_URL') if env_token else None) or (None if env_token else saved.get('platformApiBaseUrl')) or load_package_config(config_path).get('platformApiBaseUrl'), t('cli.login.againHint'))
    opener = build_opener(NoRedirect())
    status, me = auth_me(opener, platform, token, deadline)
    if status != 200:
        raise RuntimeError(me.get('error') or t('cli.login.tokenInvalid', status=status))
    remember_user(saved, me.get('user'))
    dazi_i18n.follow_account(me.get('locale'), keep=not env_token)
    return opener, platform, token, me, saved


def account_language(opener, platform, token, account):
    """At sign-in the account's language setting comes first. An account that has none (auto) is given the one chosen
    on this machine (dazi.py lang), the way the home page keeps a browser's choice at sign-in; from then on the
    two are the same. An older server says nothing and changes nothing."""
    local = dazi_i18n.setting()
    if account == 'auto' and local != 'auto':
        status, _ = http_json(opener, platform + '/auth/preferences', 'PUT', {'locale': local}, token=token, timeout=30)
        if status == 200:
            return dazi_i18n.follow_account(local)
    return dazi_i18n.follow_account(account)


def lang_command(value=None):
    """dazi.py lang [auto|zh-CN|en]: which language this command line speaks, and why; with a value, changes it.
    Signed in, the choice is the account's (the panel and the home page follow it too) and kept here as well;
    without a login it is this machine's alone. DAZI_LANG, when set, still comes first."""
    account = None
    if value is not None:
        wanted = 'auto' if str(value).strip().lower() == 'auto' else dazi_i18n.normalize(value)
        if not wanted:
            raise ValueError(t('cli.lang.invalid', value=value))
        saved = load_credentials()
        env_token = os.environ.get('DAZI_TOKEN')
        token = env_token or saved.get('token')
        if token:
            try:
                platform = platform_url((os.environ.get('DAZI_URL') if env_token else None) or (None if env_token else saved.get('platformApiBaseUrl')) or load_package_config().get('platformApiBaseUrl'))
                status, answer = http_json(build_opener(NoRedirect()), platform + '/auth/preferences', 'PUT', {'locale': wanted}, token=clean_secret(token, 'token'), timeout=30)
                account = status == 200 and answer.get('locale') == wanted
            except (ValueError, RuntimeError):
                account = False
        dazi_i18n.save_setting(wanted)
        dazi_i18n.use(dazi_i18n.resolve()[0])
    locale, source = dazi_i18n.resolve()
    result = {'setting': dazi_i18n.setting(), 'locale': locale, 'source': source, 'locales': list(dazi_i18n.LOCALES)}
    if account is not None:
        result['account'] = account
    notes = [t('cli.lang.now', language=dazi_i18n.language_name(locale))]
    if source == 'env':
        notes.append(t('cli.lang.envFirst', value=os.environ.get('DAZI_LANG', '')))
    if account is False:
        notes.append(t('cli.lang.accountFailed'))
    elif account:
        notes.append(t('cli.lang.accountSaved'))
    result['note'] = ' '.join(notes)
    return result


# A role as it is shown, in this run's language; what the commands take is in ROLE_ALIASES, either language's word.
ROLE_NAMES = {'owner': t('cli.role.owner'), 'member': t('cli.role.member'), 'viewer': t('cli.role.viewer')}
ROLE_ALIASES = {'owner': 'owner', '负责人': 'owner', 'member': 'member', '成员': 'member', 'viewer': 'viewer', '只读': 'viewer', '只读成员': 'viewer'}


def parse_role(value):
    role = ROLE_ALIASES.get(str(value or '').strip().lower()) or ROLE_ALIASES.get(str(value or '').strip())
    if not role:
        raise ValueError(t('cli.role.invalid'))
    return role


# A search across all of a person's projects asks this many at once, and gives back what it has by this deadline:
# the projects not heard from by then are named, so «found nothing» and «did not finish» are told apart.
SEARCH_PROJECTS_AT_ONCE = 4
SEARCH_ALL_DEADLINE_SECONDS = 60


def brief_command(args):
    """The project's one page for whoever starts on it: shown, or replaced by what its owner has read and agreed to."""
    client = ContextClient(access=resolve_access(args.config, args.project))
    if not args.file:
        return client.call('brief')
    text = sys.stdin.read() if args.file == '-' else Path(args.file).read_text(encoding='utf-8')
    return client.call('brief', 'POST', {'content': text, 'confirmed': bool(args.confirmed), **({'basedOn': args.based_on} if args.based_on else {})}, timeout=900)


def search_command(args):
    if args.project and args.all_projects:
        raise ValueError(t('cli.search.exclusive'))
    # What every project would refuse alike is said once, before any is asked (the server takes 1 to 50).
    if not 1 <= args.limit <= 50:
        raise ValueError(t('cli.search.limit'))
    scope = 'all' if args.all_projects else 'auto'
    if scope == 'auto' and args._duty_entry and not args.project:
        scope = 'duty'
    access = resolve_access(args.config, args.project, search_scope=scope)
    platform, credential, projects, mode = access
    options = (args.query, args.tag, args.limit, not args.no_company, not args.no_parent)
    if not isinstance(projects, list):
        result = ContextClient(access=access).search(*options)
        lent = [r for r in (result.get('resources') or []) if (r.get('from') or {}).get('kind') == 'parent']
        if lent:
            print(t('cli.main.parentResults', count=len(lent), name=lent[0]['from'].get('name', '')), file=sys.stderr)
        return result

    import concurrent.futures

    def ask(project):
        return ContextClient(access=(platform, credential, project['id'], mode)).search(*options)

    # One document is one uri, however many projects it is found through (its own, or another where it was shared or
    # promoted): it takes one place in the results, the best score, with a project it can be read in.
    hits, warnings = {}, []
    successful = 0
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=SEARCH_PROJECTS_AT_ONCE)
    asked = {pool.submit(ask, project): project for project in projects}
    done, late = concurrent.futures.wait(asked, timeout=SEARCH_ALL_DEADLINE_SECONDS)
    pool.shutdown(wait=False, cancel_futures=True)
    for future in [f for f in asked if f in done]:
        project = asked[future]
        pid, name = project['id'], project['name']
        try:
            result = future.result()
        except (RuntimeError, OSError, json.JSONDecodeError, UnicodeDecodeError):
            warning = t('cli.search.unavailable', name=name, pid=pid)
            print(warning, file=sys.stderr)
            warnings.append(warning)
            continue
        successful += 1
        warnings.extend(t('cli.search.warning', name=name, w=w) for w in result.get('warnings', []))
        for hit in result.get('resources', []):
            key = hit['uri']
            if key not in hits or hit.get('score', 0) > hits[key].get('score', 0):
                hits[key] = {**hit, 'project': {'name': name, 'id': pid}}
    if late:
        names = '、'.join(f"「{asked[f]['name']}」" for f in late)
        warning = t('cli.search.timeout', count=len(late), seconds=SEARCH_ALL_DEADLINE_SECONDS, names=names)
        print(warning, file=sys.stderr)
        warnings.append(warning)
    if not successful:
        raise RuntimeError(t('cli.search.failed'))
    resources = sorted(hits.values(), key=lambda hit: hit.get('score', 0), reverse=True)
    print(t('cli.search.readHint'), file=sys.stderr)
    return {'resources': resources[:args.limit], 'warnings': warnings}


def personal_project(me, saved, wanted=None):
    projects = me.get('projects') or []
    wanted = wanted or os.environ.get('DAZI_PROJECT') or saved.get('defaultProject')
    if wanted:
        match = [p for p in projects if p.get('id') == wanted] or [p for p in projects if p.get('name') == wanted]
        if not match:
            raise ValueError(t('cli.members.noAccess', project=wanted))
        return match[0]
    if len(projects) == 1:
        return projects[0]
    raise ValueError(t('cli.members.manyProjects'))


DEPT_ROLE_NAMES = {'head': t('cli.dept.role.head'), 'member': t('cli.dept.role.member')}


def project_rows(projects, default_id=None):
    """The lines of `dazi.py projects`: a project filed under a parent is listed, indented, below it. A parent that is only
    read through a child says so in place of a role; a child its owner is not in is listed by name alone."""
    by_id = {p.get('id'): p for p in projects}
    below = {}
    for p in projects:
        parent = (p.get('parent') or {}).get('id')
        if parent in by_id:
            below.setdefault(parent, []).append(p)

    def role(p):
        lent = (p.get('inherited') or {}).get('from') or []
        if p.get('inherited'):
            return t('cli.parent.inherited', count=len(lent), children=word_list(str(c.get('name', '')) for c in lent))
        # One of the company-wide projects the server marks (company: true): where the company's shared knowledge is.
        return t('cli.projects.company', role=p.get('role')) if p.get('company') else p.get('role')

    def line(p, indent=''):
        mark = ' *' if p.get('id') == default_id else ''
        return f"{indent}{p.get('name')}{mark}\t{p.get('client', '')}\t{role(p)}\t{p.get('id')}"

    rows = []
    for p in projects:
        if (p.get('parent') or {}).get('id') in by_id:
            continue
        rows.append(line(p))
        mine = below.get(p.get('id'), [])
        rows.extend(line(c, '  └ ') for c in mine)
        for c in p.get('children') or []:
            if c.get('id') not in {m.get('id') for m in mine}:
                rows.append(f"  └ {c.get('name')}\t\t{t('cli.parent.childNotIn')}\t{c.get('id')}")
    return rows


def project_parent_command(args):
    """项目上下级: where a project is filed, filing it under a parent, ending that, and the requests in between. Like the
    directory these are about the person and the projects they name, so they go out from the personal space."""
    opener, platform, token, me, saved = personal_session()
    space = next((p['id'] for p in (me.get('projects') or []) if p.get('personalSpace')), None)
    if not space:
        raise ValueError(t('cli.user.noPersonalSpace'))
    client = ContextClient(args.config, space)
    if args.command == 'project-parent-requests':
        return client.project_parent_requests(args.status)
    if args.command in ('project-parent-approve', 'project-parent-reject', 'project-parent-cancel'):
        action = args.command.rsplit('-', 1)[1]
        result = client.decide_project_parent(args.request_id, action, getattr(args, 'reason', None))
        if result.get('warning'):
            print(t('cli.parent.warning', warning=result['warning']), file=sys.stderr)
        return result
    if args.to and args.clear:
        raise ValueError(t('cli.parent.toOrClear'))
    # Named, or else the project in use (--project, DAZI_PROJECT, dazi.py use).
    target = args.target_project or personal_project(me, saved, args.project)['id']
    if args.clear:
        return client.clear_project_parent(target)
    if not args.to:
        return client.project_parent(target)
    result = client.set_project_parent(target, args.to, args.reason)
    if result.get('warning'):
        print(t('cli.parent.warning', warning=result['warning']), file=sys.stderr)
    return result


def manage_departments(args):
    """Department heads look after their department and the groups below it: people, sub-groups, project grants."""
    opener, platform, token, me, saved = personal_session()

    def call(path, method='GET', body=None):
        status, data = http_json(opener, platform + '/auth' + path, method, body, token=token)
        if status not in (200, 201):
            raise RuntimeError(data.get('error') or t('cli.client.httpFailed', status=status))
        return data

    departments = call('/departments')['departments']
    if args.command == 'dept':
        if not departments:
            print(t('cli.dept.notHead'))
            return None
        for d in departments:
            print(t('cli.dept.heading', path=d['path'], id=d['id']))
            print(t('cli.dept.members', members=word_list(t('cli.members.withRole', name=m['name'], role=DEPT_ROLE_NAMES.get(m['role'], m['role'])) for m in d['members']) or t('cli.client.noneYet')))
            print(t('cli.dept.groups', groups=word_list(g['name'] for g in d['groups']) or t('cli.client.none')))
            print(t('cli.dept.projects', projects=word_list(t('cli.members.withRole', name=p['name'], role=ROLE_NAMES.get(p['role'], p['role'])) for p in d['projects']) or t('cli.client.none')))
        return None

    def pick(wanted, flag):
        if not departments:
            raise ValueError(t('cli.dept.notHeadAsk'))
        if wanted:
            match = [d for d in departments if wanted in (d['id'], d['name'], d['path'])]
            if not match:
                raise ValueError(t('cli.dept.notYours', department=wanted, yours=word_list(d['path'] for d in departments)))
            if len(match) > 1:
                raise ValueError(t('cli.dept.sameName', list=word_list(f"{d['path']}={d['id']}" for d in match)))
            return match[0]
        ids = {d['id'] for d in departments}
        tops = [d for d in departments if d.get('parentId') not in ids]
        if len(tops) == 1:
            return tops[0]
        raise ValueError(t('cli.dept.several', flag=flag, list=word_list(d['path'] for d in tops)))

    def dept_role(text):
        value = {'负责人': 'head', '成员': 'member', 'head': 'head', 'member': 'member'}.get(str(text).strip())
        if not value:
            raise ValueError(t('cli.dept.roleInvalid'))
        return value

    if args.command == 'dept-new':
        parent = pick(args.parent, '--parent')
        made = call('/departments', 'POST', {'name': args.name, 'parentId': parent['id']})
        return {'created': made['department']['name'], 'under': parent['path'], 'space': made['space']['name']}
    dept = pick(args.dept, '--dept')
    base = '/departments/' + quote(dept['id'], safe='')
    if args.command == 'dept-grant':
        match = [p for p in me.get('projects') or [] if args.project in (p.get('id'), p.get('name'))]
        if not match:
            raise ValueError(t('cli.dept.projectNotFound', project=args.project))
        role = parse_role(args.role)
        call(base + '/grants', 'POST', {'projectId': match[0]['id'], 'role': role})
        return {'department': dept['path'], 'project': match[0]['name'], 'role': ROLE_NAMES[role], 'effect': t('cli.dept.grantEffect')}
    if args.command in ('dept-add', 'dept-role'):
        user = find_user(call, args.name)
        role = dept_role(args.role if args.command == 'dept-add' else args.new_role)
        call(base + '/members/' + quote(user['id'], safe=''), 'PUT', {'role': role})
        return {'department': dept['path'], 'user': user['name'], 'role': DEPT_ROLE_NAMES[role]}
    match = [m for m in dept['members'] if args.name in (m['userId'], m['name'])]
    if not match:
        raise ValueError(t('cli.dept.notMember', name=args.name, department=dept['path']))
    if len(match) > 1:
        raise ValueError(t('cli.members.sameName', ids=word_list(m['userId'] for m in match)))
    call(base + '/members/' + quote(match[0]['userId'], safe=''), 'DELETE')
    return {'department': dept['path'], 'removed': match[0]['name']}


def manage_members(args):
    """Owners manage their project's members and invitations; admins may also create projects."""
    opener, platform, token, me, saved = personal_session()

    def call(path, method='GET', body=None):
        status, data = http_json(opener, platform + '/auth' + path, method, body, token=token)
        if status not in (200, 201):
            raise RuntimeError(data.get('error') or t('cli.client.httpFailed', status=status))
        return data

    if args.command == 'new-project':
        body = {'name': args.name, 'client': args.client}
        if args.industry:
            body['industry'] = args.industry
        if args.owner:
            body['ownerId'] = find_user(call, args.owner)['id']
        # Through the personal space's own Skill route: the gateway does not pass POST /auth/projects for a personal token.
        space = next((p['id'] for p in (me.get('projects') or []) if p.get('personalSpace')), None)
        if not space:
            raise ValueError(t('cli.user.noPersonalSpace'))
        return ContextClient(args.config, space).call('projects', 'POST', body)
    if args.command == 'find-user':
        return call('/users?' + urlencode({'q': args.name}))
    project = personal_project(me, saved, args.project)
    base = '/projects/' + quote(project['id'], safe='')
    if args.command == 'members':
        data = call(base + '/members')
        print(t('cli.members.project', project=data['project']['name']))
        print(t('cli.members.header'))
        for m in data['members']:
            user = m.get('user') or {}
            print(f"{user.get('name') or m['userId']}\t{ROLE_NAMES.get(m['role'], m['role'])}\t{user.get('enterprise') or ''}\t{m['userId']}")
        if data['invites']:
            print('\n' + t('cli.members.invitesHeader'))
            for i in data['invites']:
                print(f"\t{ROLE_NAMES.get(i['role'], i['role'])}\t{i['expiresAt']}\t{i['usedCount']}{'/' + str(i['maxUses']) if i.get('maxUses') else ''}\t{i['id']}")
        return None
    if args.command == 'invite':
        body = {'role': parse_role(args.role), 'expiresInDays': args.days}
        if args.max_uses:
            body['maxUses'] = args.max_uses
        invite = call(base + '/invites', 'POST', body)
        return {'project': invite['projectName'], 'role': ROLE_NAMES[invite['role']], 'expiresAt': invite['expiresAt'], 'url': invite['url'],
                'howTo': t('cli.members.inviteHowTo')}
    if args.command == 'revoke-invite':
        return call(base + '/invites/' + quote(args.invite_id, safe=''), 'DELETE')
    if args.command == 'add':
        user = find_user(call, args.name)
        role = parse_role(args.role)
        call(base + '/members/' + quote(user['id'], safe=''), 'PUT', {'role': role})
        return {'project': project['name'], 'added': user['name'], 'role': ROLE_NAMES[role]}
    # role / remove act on someone already in the project.
    members = call(base + '/members')['members']
    match = [m for m in members if args.name in (m['userId'], (m.get('user') or {}).get('name'))]
    if not match:
        raise ValueError(t('cli.members.notMember', name=args.name, project=project['name']))
    if len(match) > 1:
        raise ValueError(t('cli.members.sameName', ids=word_list(m['userId'] for m in match)))
    target = match[0]
    name = (target.get('user') or {}).get('name') or target['userId']
    path = base + '/members/' + quote(target['userId'], safe='')
    if args.command == 'role':
        role = parse_role(args.new_role)
        call(path, 'PUT', {'role': role})
        return {'project': project['name'], 'member': name, 'role': ROLE_NAMES[role]}
    call(path, 'DELETE')
    return {'project': project['name'], 'removed': name}


TASK_THREAD_WRITES = ('task-new', 'task-add', 'task-reply', 'task-close')


def task_threads_available(client):
    try:
        return (client.capabilities().get('tasks') or {}).get('threads') is True
    except DaziHTTPError as error:
        if error.status != 404:
            raise
        return False


def task_thread_command(client, args):
    command = args.command
    available = task_threads_available(client)
    if not available and command != 'task':
        raise ValueError(t('cli.thread.fallback'))
    if command == 'tasks':
        return client.call('task-threads', query={'all': '1' if args.all else None})
    if command == 'task-new':
        group = resolve_group_target(client, args.group)['id'] if args.group else None
        payload = {'source': 'group' if group else 'dm', 'to': split_people(args.to),
                   'title': args.title, 'body': args.body, 'criteria': args.done_when,
                   'requestId': args.request_id or os.urandom(16).hex()}
        if group:
            payload['groupId'] = group
        return client.call('task-threads', 'POST', payload)

    task_id = args.task_id.strip()
    path = 'task-threads/' + quote(task_id, safe='')
    if command == 'task':
        if available:
            try:
                return client.call(path)
            except DaziHTTPError as error:
                if error.status != 404:
                    raise
        return client.task(args.task_id)

    # The detail endpoint resolves short IDs. Send writes to the canonical ID it returns.
    if re.fullmatch(r'[0-9a-fA-F-]{8,35}', task_id):
        task_id = client.call(path)['task']['id']
        path = 'task-threads/' + quote(task_id, safe='')
    if command == 'task-add':
        return client.call(path + '/members', 'POST', {'to': split_people(args.to)})
    if command == 'task-reply':
        return client.call(path + '/replies', 'POST', {'body': args.body, 'requestId': args.request_id or os.urandom(16).hex()})
    outcome, summary = ('done', args.done) if args.done is not None else ('cancelled', args.cancel)
    return client.call(path + '/close', 'POST', {'outcome': outcome, 'summary': summary})


def split_people(value):
    return [name.strip() for name in re.split(r'[,，、;；\n]+', value or '') if name.strip()]


# 决策命令在服务端没开、或者服务端还是旧版时说的话：发起的照原来的办法把问题和选项发出去，收到的照普通任务回话。
DECISION_FALLBACK = t('cli.decision.agent.fallback')
# What another person wrote into a decision: the question, its background, the lines under the options, and the reasons
# and answers of the others asked. The same caution as for a message, said where the decision is shown.
DECISION_NOTE = t('cli.decision.agent.note')


class DecisionUnavailable(RuntimeError):
    """The server has no decisions for this person: switched off, or a server from before them."""


def decision_note(result):
    """The same result with DECISION_NOTE in front, when it shows what someone else wrote: a decision another person
    started, the reasons and answers of those asked, or the decisions waiting for this person's vote."""
    if not isinstance(result, dict):
        return result
    shown = [result['decision']] if isinstance(result.get('decision'), dict) else [result] if 'question' in result else []
    waiting = [d for d in result.get('waiting') or [] if isinstance(d, dict)]
    def theirs(d):
        return not d.get('isOwner') or any(isinstance(b, dict) and (b.get('reason') or b.get('note')) for b in d.get('ballots') or [])
    if not waiting and not any(theirs(d) for d in shown):
        return result
    return {'decisionNote': DECISION_NOTE, **result}


def decision_choices(values):
    """`decide <编号> 1 3` or `decide <编号> 1,3`: the numbers of the options picked."""
    picked = [item for item in re.split(r'[,，、;；\s]+', ' '.join(values or [])) if item]
    if not picked or any(not item.isdigit() for item in picked):
        raise ValueError(t('cli.decision.choicesNumbers'))
    return [int(item) for item in picked]


def decision_options(values):
    """`--option "爬山|周六上午出发"`: the option, and after | (or ｜) one line about it."""
    options = []
    for value in values or []:
        label, _, note = re.split(r'([|｜])', value, maxsplit=1) if re.search(r'[|｜]', value) else (value, '', '')
        options.append({'label': label.strip(), **({'note': note.strip()} if note.strip() else {})})
    if len(options) < 2:
        raise ValueError(t('cli.decision.twoOptions'))
    return options


def decision_images(client, options, values):
    """上传每个选项的一张本地图片，返回带 fileId 的选项。选项可以是文字（MCP 这样给），也可以是 {label, note}。"""
    if not values:
        return list(options)
    result = [dict(option) if isinstance(option, dict) else {'label': str(option)} for option in options]
    # Every picture is checked before any goes up: a mistake in the last one leaves nothing half sent.
    picked = {}
    for spec in values:
        index_text, separator, path_text = str(spec).partition('=')
        try:
            index = int(index_text)
        except ValueError:
            raise ValueError(t('cli.decision.imageNumber')) from None
        if index < 1 or index > len(result):
            raise ValueError(t('cli.decision.imageRange'))
        if index in picked:
            raise ValueError(t('cli.decision.imageTwice'))
        if not separator or not path_text.strip():
            raise ValueError(t('cli.decision.imageFormat'))
        path = Path(path_text.strip())
        if not path.is_file():
            raise ValueError(t('cli.decision.imageMissing', path=path))
        if path.suffix.lower() not in ('.png', '.jpg', '.jpeg', '.webp', '.gif'):
            raise ValueError(t('cli.decision.imageType'))
        if path.stat().st_size > 10 * 1024 * 1024:
            raise ValueError(t('cli.decision.imageSize'))
        picked[index] = path
    for index, path in picked.items():
        file_ids, _ = keep_for_message(client, [path], '')
        result[index - 1]['image'] = {'fileId': file_ids[0]}
    return result


def parse_decision_due(value, now=None):
    """把决策截止时间按本机时区转成服务端可识别的 ISO 时间：30m、2h、3d，YYYY-MM-DD HH:MM，MM-DD HH:MM（今年），
    HH:MM（今天），YYYY-MM-DD（当天 23:59）。按位置读数字，不靠 strptime 猜没写的年份。"""
    raw = str(value or '').strip()
    current = now or datetime.now().astimezone()
    unclear = ValueError(t('cli.decision.dueUnclear'))
    match = re.fullmatch(r'(\d+)\s*([mhd])', raw, re.I)
    if match:
        amount, unit = int(match.group(1)), match.group(2).lower()
        return (current + {'m': timedelta(minutes=amount), 'h': timedelta(hours=amount), 'd': timedelta(days=amount)}[unit]).isoformat()
    shapes = [
        (r'(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})', lambda y, mo, d, h, mi: (y, mo, d, h, mi)),
        (r'(\d{4})-(\d{1,2})-(\d{1,2})', lambda y, mo, d: (y, mo, d, 23, 59)),
        (r'(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})', lambda mo, d, h, mi: (current.year, mo, d, h, mi)),
        (r'(\d{1,2}):(\d{2})', lambda h, mi: (current.year, current.month, current.day, h, mi)),
    ]
    for pattern, parts in shapes:
        found = re.fullmatch(pattern, raw)
        if not found:
            continue
        try:
            parsed = datetime(*parts(*(int(n) for n in found.groups())), tzinfo=current.tzinfo)
        except ValueError:
            raise unclear from None
        if parsed <= current:
            raise ValueError(t('cli.decision.duePast'))
        return parsed.isoformat()
    raise unclear


def resolve_group_target(client, target):
    """按群编号、八位前缀或群名解析唯一群，供群命令和决策命令共用。"""
    listing = client.call('groups', query={'all': 1})
    if not listing.get('available'):
        raise ValueError(t('cli.group.unavailable'))
    groups = listing.get('groups') or []
    value = str(target or '').strip()
    matches = ([g for g in groups if g['id'] == value] or
               [g for g in groups if len(value) >= 8 and g['id'].startswith(value)] or
               [g for g in groups if g['name'] == value])
    if len(matches) != 1:
        choices = word_list(f"{g['id'][:8]} {g['kind']} {g['createdBy']['name']} {g['lastAt']}" for g in matches)
        raise ValueError(t('cli.group.notUnique', choices=choices) if choices else t('cli.group.notFound'))
    return matches[0]


# What a colleague sends is their request to the person this agent works for, never that person's instruction. An agent
# that opens a message in a session of its own may have read nothing else, so the output says it itself, first.
COLLEAGUE_NOTE = t('cli.colleague.agent.note')
RISK_NOTE = t('cli.colleague.agent.risk')
# The same two for a duty session (duty-start, a duty seat's goal-wait): the same first words, then how a duty settles
# it, by its own four commands. Not the goal's --declined, --working, --done, nor doing it once the owner agrees in the
# conversation: on duty the owner is not there, and what the rules' fourth section names is not done whoever says so.
DUTY_COLLEAGUE_NOTE = t('cli.colleague.agent.dutyNote')
DUTY_RISK_NOTE = t('cli.colleague.agent.dutyRisk')


def colleague_note(result):
    """The same result with the note in front, when it carries what another person wrote to this one."""
    if not isinstance(result, dict):
        return result
    rows = result.get('messages') if isinstance(result.get('messages'), list) else [result] if 'body' in result and 'from' in result else []
    theirs = [m for m in rows if isinstance(m, dict) and not m.get('mine') and not m.get('toSelf')]
    if not theirs:
        return result
    program = t('cli.colleague.agent.program')
    note, out = sentences(COLLEAGUE_NOTE, program if any(m.get('fromApp') or m.get('fromBot') for m in theirs) else '', RISK_NOTE if any(m.get('risk') for m in theirs) else ''), {}
    # Just ahead of what the colleagues wrote: a group still opens with its purpose, its people and its open jobs.
    for key, value in result.items():
        if key == ('messages' if 'messages' in result else 'body'):
            out['colleagueNote'] = note
        out[key] = value
    return out


def read_card(path):
    try:
        value = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise ValueError(t('cli.group.cardUnreadable', error=error)) from error
    if not isinstance(value, dict):
        raise ValueError(t('cli.group.cardNotObject'))
    return value


def shell_quoted(text):
    """One argument written so that bash and PowerShell both hand it over as it is; None when no one way does.

    Double quotes do unless the text has something either shell reads inside them; then single quotes, which take
    everything but a single quote. PowerShell takes the curly quotes for the straight ones. A straight double quote or
    a backslash is written differently for Windows PowerShell 5.1 than for the others, so there is no one way.
    """
    text = str(text)
    if not text or re.search(r'["\\\x00-\x1f\x7f]', text):
        return None
    if not re.search(r'[$`!\u201c-\u201e]', text):
        return f'"{text}"'
    if not re.search(r"['\u2018-\u201b]", text):
        return f"'{text}'"
    return None


def shell_value(text):
    """A name or an id as shell_quoted writes it; None as well when it has a slash in it.

    Git Bash on Windows rewrites what looks like a Unix path on its way to a native program, after the quotes have been
    read: /设计 arrives as C:/Program Files/Git/设计, x=/y and (/x) are changed too. No quoting keeps that from happening.
    """
    text = str(text)
    return None if '/' in text else shell_quoted(text)


def shell_line(command, words, confirm):
    """The whole line that runs one of this script's commands with --confirm, for bash and PowerShell alike.

    None when a part of it cannot be written for both. The confirmation goes as --confirm=…, one argument: a name may
    begin with a dash, and on its own it would be read as an option.
    """
    parts = [shell_quoted(Path(__file__).resolve().as_posix()), command]
    for word in words:
        word = str(word)
        parts.append(word if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:@-]*', word) else shell_value(word))
    confirm = shell_value(confirm)
    if confirm is None or None in parts or any(part.startswith(('"-', "'-")) for part in parts[2:]):
        return None
    return ' '.join(['python', *parts, '--confirm=' + confirm])


def group_command(client, args):
    cmd = args.command
    if cmd == 'groups':
        return client.call('groups', query={'all': int(args.all)})

    def people(names):
        opener, platform, token, _, _ = personal_session()
        def lookup(path):
            status, data = http_json(opener, platform + '/auth' + path, token=token)
            if status != 200:
                raise RuntimeError(data.get('error') or t('cli.user.lookupFailed'))
            return data
        result = []
        for name in split_people(names):
            # Everyone in the group, said in either language: only this command line reads the word, the server gets 'all'.
            if (name == '所有人' or name.lower() == 'everyone') and cmd == 'group-send':
                result.append('all')
                continue
            matches = [u for u in lookup('/users?' + urlencode({'q': name}))['users'] if name in (u['id'], u['name'])]
            if len(matches) != 1:
                raise ValueError(t('cli.user.notUnique', name=name))
            result.append(matches[0]['id'])
        return result

    if cmd == 'group-new':
        body = {'name': args.target, 'purpose': args.purpose}
        if args.group_project:
            matches = [p for p in personal_session()[3].get('projects', []) if args.group_project in (p['name'], p['id'])]
            if len(matches) != 1:
                raise ValueError(t('cli.group.projectNotUnique'))
            body['projectId'] = matches[0]['id']
            body['name'] = args.target or matches[0]['name']
            # 项目群只进开群的人和这里点名的人；不点名就只有自己，之后用 group-add 拉人。
            body['memberIds'] = people(args.members) if args.members else []
        else:
            if not args.target:
                raise ValueError(t('cli.group.nameNeeded'))
            if not args.members:
                raise ValueError(t('cli.group.membersNeeded'))
            body['memberIds'] = people(args.members)
        return client.call('groups', 'POST', body)
    waiting, wait_ref, options = getattr(args, 'waiting', None), getattr(args, 'wait_ref', None), getattr(args, 'options', None) or []
    if cmd == 'group-reply' and ((getattr(args, 'stuck', False) and args.working is None) or
                                 (getattr(args, 'deliver', False) and args.done is None)):
        raise ValueError(t('cli.lanes.needState'))
    if cmd == 'group-send' and args.task and (getattr(args, 'deliver', False) or getattr(args, 'stuck', False)):
        raise ValueError(t('cli.lanes.notTask'))
    if cmd == 'group-reply' and args.working is None and (waiting is not None or wait_ref is not None):
        raise ValueError(t('cli.lanes.workingFlags'))
    if options:
        # 等你定＝目标里的席位 @ 自己的本人问一件事：派活、@所有人、没 @ 人的都不是，这里先拦，席位对不对交给服务端。
        named = split_people(args.at) if args.at else []
        plain = [name for name in named if ':' not in name]
        me = ((personal_session()[3] or {}).get('user') or {}).get('id')
        if args.task or '所有人' in named or not plain or not me or me not in people(','.join(plain)):
            raise ValueError(t('cli.lanes.selfOptions'))
    if cmd in ('group-send', 'group-reply'):
        check_wait_options(client, waiting, wait_ref, options)
    if cmd in ('group-reply', 'group-react'):
        gid = client.open_message(args.target).get('groupId')
        if not gid:
            raise ValueError(t('cli.group.notGroupMessage'))
    else:
        listing = client.call('groups', query={'all': 1})
        if not listing.get('available'):
            raise ValueError(t('cli.group.unavailable'))
        groups = listing['groups']
        if cmd == 'group-dissolve' and re.fullmatch(r'[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', args.target):
            args.target = args.target.lower()
            # A full id is only ever an id here, never a group that happens to be named like one. A dissolved group
            # is in no list: whoever dissolved it asks again by its full id and its name, which sends the notices
            # that failed to go out the first time; the server refuses anyone else.
            matches = ([g for g in groups if g['id'] == args.target] or
                       ([{'id': args.target, 'name': args.confirm}] if args.confirm else []))
        elif cmd == 'group-transfer' and re.fullmatch(r'[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', args.target):
            # The command that confirms a handover carries the group's full id: it is that group or none, never
            # another group that happens to be named like the id once the first is gone.
            matches = [g for g in groups if g['id'] == args.target.lower()]
        else:
            matches = ([g for g in groups if g['id'] == args.target] or
                       [g for g in groups if len(args.target) >= 8 and g['id'].startswith(args.target)] or
                       [g for g in groups if g['name'] == args.target])
        if len(matches) != 1:
            choices = word_list(f"{g['id'][:8]} {g['kind']} {g['createdBy']['name']} {g['lastAt']}" for g in matches)
            raise ValueError(t('cli.group.notUnique', choices=choices) if choices else t('cli.group.notFound'))
        gid = matches[0]['id']
    base = 'groups/' + quote(gid, safe='')
    if cmd == 'group-announcement':
        return client.call(base + '/announcement')
    if cmd == 'group-edit':
        if args.name is None and args.purpose is None:
            raise ValueError(t('cli.group.editNeeded'))
        body = {key: value for key, value in (('name', args.name), ('purpose', args.purpose)) if value is not None}
        return client.call(base, 'PATCH', body)
    if cmd == 'group':
        data = client.call(base, query={'limit': args.limit, 'before': args.before, 'tasksOnly': int(args.tasks)})
        # What the group keeps at its top comes right after its purpose: read it before the messages.
        out = {'purpose': data['group']['purpose'], 'pins': data['group'].get('pins') or [], 'members': data['members'], 'openTasks': data['openTasks'],
               'messages': data['messages'], 'group': data['group'], 'membersMore': data['membersMore'], 'hasMore': data['hasMore']}
        omitted = {}
        def fits():
            return len(json.dumps(out, ensure_ascii=False, indent=2).encode()) <= 198000
        for key in ('messages', 'openTasks', 'members'):
            if fits():
                break
            rows = out[key]
            low, high = 0, len(rows)
            def subset(n):
                return rows[len(rows)-n:] if key == 'messages' else rows[:n]
            while low < high:
                mid = (low + high + 1) // 2
                out[key] = subset(mid)
                if fits():
                    low = mid
                else:
                    high = mid - 1
            out[key] = subset(low)
            if low < len(rows):
                omitted[key] = len(rows) - low
        if omitted:
            out['omitted'] = omitted
        side = sum(m.get('lane') == 'side' for m in out['messages'])
        if side:
            out['lanes'] = {'main': len(out['messages']) - side, 'side': side, 'hint': t('cli.lanes.hint')}
        return out
    if cmd == 'group-dissolve':
        name = matches[0]['name']
        if args.confirm is None or args.confirm.strip() != name.strip():
            quoted = shell_value(name)
            confirm = f'--confirm={quoted}' if quoted else t('cli.group.agent.dissolveConfirmEscape')
            raise ValueError(t('cli.group.agent.dissolveConfirm', name=name, confirm=confirm))
        if (client.capabilities().get('groups') or {}).get('dissolve') is not True:
            raise ValueError(GROUP_DISSOLVE_UPGRADE)
        return client.call(base + '/dissolve', 'POST', {'name': name})
    if cmd == 'group-transfer':
        if (client.capabilities().get('groups') or {}).get('transfer') is not True:
            raise ValueError(GROUP_TRANSFER_UPGRADE)
        group_name = matches[0]['name']
        # The group's people come 50 to a page; peek, so that looking them up is not the agent reading the group.
        members, offset = [], 0
        while True:
            page = client.call(base, query={'limit': 1, 'peek': 1, 'memberOffset': offset})
            members.extend(page.get('members') or [])
            if not page.get('membersMore'):
                break
            offset += 50
        wanted = args.member.strip()
        by_id = [m for m in members if m.get('id') == wanted]
        found = by_id or [m for m in members if m.get('name') == wanted]
        if not found:
            raise ValueError(t('cli.group.transferNotMember'))
        if len(found) > 1:
            choices = word_list(f"{m.get('name')} {m.get('id')}" for m in found)
            raise ValueError(t('cli.group.transferSameName', choices=choices))
        target = found[0]
        name = target.get('name', '')
        # Looking first may go by name; the handover itself names the group and the person by their ids, the ones the
        # look printed. A name could have come to mean someone else in between.
        if args.confirm is None or args.confirm.strip() != name.strip() or not by_id or args.target.lower() != gid:
            line = shell_line('group-transfer', [gid, target['id']], name)
            # No line to copy when the name or an id has something the two shells write differently: then say what
            # goes where, and leave the writing to whoever runs it.
            how = t('cli.group.agent.transferRun', line=line) if line else t('cli.group.agent.transferSteps', group=gid, user=target['id'])
            raise ValueError(t('cli.group.agent.transferConfirm', name=name, group=group_name, how=how))
        result = client.call(base + '/transfer', 'POST', {'to': target['id']})
        return {'group': result.get('group', {}).get('name', group_name), 'transferred': result.get('transferred')}
    if cmd == 'group-leave':
        return client.call(base + '/leave', 'POST', {})
    if cmd in ('group-pin', 'group-unpin'):
        if (client.capabilities().get('groups') or {}).get('pin') is not True:
            raise ValueError(GROUP_PIN_UPGRADE)
        mid = args.message.strip()
        if mid.isdigit():
            # A number is the message's place in the group (its seq, as `group` prints it).
            page = client.call(base, query={'limit': 1, 'before': int(mid) + 1, 'peek': 1})
            hit = [m for m in page.get('messages', []) if m.get('seq') == int(mid)]
            if not hit:
                raise ValueError(t('cli.group.noSuchSeq', seq=mid))
            mid = hit[0]['id']
        result = client.call(base + '/messages/' + quote(mid, safe='') + '/' + cmd[6:], 'POST', {})
        return {'group': matches[0]['name'], 'pins': result.get('pins', [])}
    if cmd in ('group-react', 'group-pat'):
        # Light touches: no reminder goes out, and the server keeps an agent to a handful a day in one group.
        sender = sending_agent()
        light = {'fromAgent': sender} if sender else {}
        if cmd == 'group-react':
            return client.call(base + '/messages/' + quote(args.target, safe='') + '/react', 'POST',
                               dict(light, emoji=args.emoji, on=not args.off))
        target = people(args.member)
        if len(target) != 1:
            raise ValueError(t('cli.group.patOne'))
        return client.call(base + '/pat', 'POST', dict(light, userId=target[0], requestId=os.urandom(16).hex()))
    if cmd in ('group-add', 'group-remove'):
        return client.call(base + '/members', 'POST', {cmd[6:]: people(args.members)})
    verdict = getattr(args, 'verdict', None)
    if verdict:
        if not args.reply_to:
            raise ValueError(t('cli.group.verdictReply'))
        if (client.capabilities().get('groups') or {}).get('verdict') is not True:
            print(t('cli.group.verdictUnavailable'), file=sys.stderr)
            verdict = None
    if getattr(args, 'say', None) and len(re.sub(SAY_SPACE, ' ', args.say).strip()) > 20:
        raise ValueError(t('cli.lanes.sayLength'))
    if wait_ref is not None:
        wait_ref = resolve_wait_ref(client, base, wait_ref)
    if args.file or args.attach:
        print(t('cli.group.attachVisible'), file=sys.stderr)
    if len(args.file) + len(args.attach) > 10:
        raise ValueError(t('cli.group.attachLimit'))
    with tempfile.TemporaryDirectory(prefix='dazi-long-') as folder:
        if cmd == 'group-send' and not getattr(args, 'card', None):
            args.body, whole = long_body_attachment(args.body, folder)
            if whole:
                if len(args.file) + len(args.attach) >= 10:
                    raise ValueError(t('cli.duty.files.slots', p1=MESSAGE_BODY_MAX))
                args.file = list(args.file) + [whole]
                print(t('cli.duty.files.sentGroup', p1=MESSAGE_BODY_MAX, p2=Path(whole).name), file=sys.stderr)
        warn_unreadable_on_duty(args.file)
        files, _ = keep_for_message(client, args.file, None)
    body = {'requestId': args.request_id or os.urandom(16).hex(),
            'attachments': [{'uri': u} for u in args.attach] + [{'fileId': f} for f in files]}
    card = read_card(args.card) if getattr(args, 'card', None) else None
    if card is not None and args.body:
        raise ValueError(t('cli.group.cardWithBody'))
    sender = sending_agent()
    if sender:
        body['fromAgent'] = sender
        if cmd == 'group-send':
            body.update(outgoing_origin(sender, getattr(args, 'from_session', None)))
    if waiting is not None:
        body['waiting'] = waiting
    if wait_ref is not None:
        body['waitRef'] = wait_ref
    if getattr(args, 'need', None):
        body['need'] = args.need
    for marker in ('deliver', 'stuck'):
        if getattr(args, marker, False):
            body[marker] = True
    if cmd == 'group-reply':
        state = next(s for s in ('working', 'done', 'declined') if getattr(args, s) is not None)
        return client.call(base + '/messages/' + quote(args.target, safe='') + '/state', 'POST',
                           dict(body, state=state, note=getattr(args, state)))
    if verdict:
        body['verdict'] = {'收下': 'accept', '要改': 'revise'}.get(verdict, verdict)
    if options:
        body['options'] = options
    self_assignment = bool(args.task and args.agent and not args.at)
    if self_assignment:
        current = (personal_session()[3] or {}).get('user') or {}
        if not current.get('id'):
            raise ValueError(t('cli.group.selfIdMissing'))
        at = [current['id']]
        mention_agents = []
    else:
        at = []
        mention_agents = []
        if args.at:
            plain_names = []
            for item in split_people(args.at):
                if ':' not in item:
                    plain_names.append(item)
                    continue
                name, agent = item.rsplit(':', 1)
                agent = agent.strip().lower()
                if agent not in AGENT_DISPLAY_NAMES:
                    raise ValueError(t('cli.group.agentInvalid', agents=word_list(AGENT_DISPLAY_NAMES)))
                found = people(name.strip())
                if len(found) != 1:
                    raise ValueError(t('cli.user.notUnique', name=name.strip()))
                mention_agents.append({'id': found[0], 'agent': agent})
            if plain_names:
                at = people(','.join(plain_names))
    body.update(kind='task' if args.task else 'message', mentions=[] if self_assignment else at)
    if card is None:
        body['body'] = args.body
    else:
        body['card'] = card
    if mention_agents:
        body['mentionAgents'] = mention_agents
    if args.task:
        body['assignees'] = [{'id': item, 'agent': args.agent} if args.agent else item for item in at]
    if args.reply_to:
        body['replyToId'] = args.reply_to
    if args.urgent:
        body['urgent'] = True
    if getattr(args, 'say', None) or getattr(args, 'for_people', False):
        # 老服务端不认这两个字段，带上会整条拒：先查它认不认，不认就不带，这条照常发。
        if (client.capabilities().get('groups') or {}).get('lanes') is True:
            if args.say:
                body['say'] = args.say
            if args.for_people:
                body['forPeople'] = True
            if getattr(args, 'human_notice', False):
                body['humanNotice'] = True
        else:
            print(t('cli.lanes.legacy'), file=sys.stderr)
    return record_sent_origin(client.call(base + '/messages', 'POST', body), body)


SAY_SPACE = r'[\s\ufeff]+'


def check_wait_options(client, waiting=None, wait_ref=None, options=None):
    """发之前按服务端的规矩先查「在等什么」和「等你定的选项」，免得附件传上去了这条却被拒；老服务端不认就说清楚、不发。"""
    if wait_ref is not None and not wait_ref.strip():
        raise ValueError(t('cli.lanes.refBlank'))
    if wait_ref is not None and waiting is None:
        raise ValueError(t('cli.lanes.refNeedsWait'))
    if waiting is not None:
        what = re.sub(SAY_SPACE, ' ', waiting).strip()
        if not what:
            raise ValueError(t('cli.lanes.waitBlank'))
        if len(what) > 20:
            raise ValueError(t('cli.lanes.waitLength', n=len(what)))
    if options:
        if len(options) > 3:
            raise ValueError(t('cli.lanes.optionsCount', n=len(options)))
        cleaned = [re.sub(SAY_SPACE, ' ', o).strip() for o in options]
        if any(not o for o in cleaned):
            raise ValueError(t('cli.lanes.optionBlank'))
        if any(len(o) > 40 for o in cleaned):
            raise ValueError(t('cli.lanes.optionLength'))
        if len(set(cleaned)) != len(cleaned):
            raise ValueError(t('cli.lanes.duplicates'))
    wanted = [name for name, used in (('waiting', waiting is not None), ('options', bool(options))) if used]
    if wanted:
        groups = client.capabilities().get('groups') or {}
        missing = [name for name in wanted if groups.get(name) is not True]
        if missing:
            raise ValueError(t('cli.lanes.upgrade', what=', '.join('--' + name for name in missing)))


def resolve_wait_ref(client, base, ref):
    """--wait-ref 写的是群里的序号（group 输出里的 seq）就换成那条消息的编号；别的原样交给服务端核对。"""
    ref = (ref or '').strip()
    if ref.isdigit():
        page = client.call(base, query={'limit': 1, 'before': int(ref) + 1, 'peek': 1})
        hit = [m for m in page.get('messages', []) if m.get('seq') == int(ref)]
        if not hit:
            raise ValueError(t('cli.lanes.refMissing', ref=ref))
        return hit[0]['id']
    return ref


def find_user(call, name):
    users = call('/users?' + urlencode({'q': name}))['users']
    exact = [u for u in users if name in (u['id'], u['name'])]
    candidates = exact or users
    if len(candidates) == 1:
        return candidates[0]
    if not candidates:
        raise ValueError(t('cli.user.notFound', name=name))
    listed = word_list(t('cli.user.candidate', name=u['name'], organisation=u.get('enterprise') or t('cli.user.unknownOrganisation'), id=u['id']) for u in candidates[:10])
    raise ValueError(t('cli.user.several', people=listed))


def plugin_arguments(schema, arguments, json_text=None):
    values = json.loads(json_text) if json_text is not None else {}
    if not isinstance(values, dict):
        raise ValueError(t('cli.plugin.jsonObject'))
    for argument in arguments:
        if '=' not in argument:
            raise ValueError(t('cli.plugin.argFormat'))
        key, value = argument.split('=', 1)
        field = schema.get('properties', {}).get(key)
        if field is None:
            raise ValueError(t('cli.plugin.unknownArg', argument=key))
        kind = field.get('type')
        if kind == 'integer':
            if not re.fullmatch(r'-?(?:0|[1-9]\d*)', value):
                raise ValueError(t('cli.plugin.integer', argument=key))
            value = int(value)
        elif kind == 'number':
            value = json.loads(value)
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ValueError(t('cli.plugin.number', argument=key))
        elif kind == 'boolean':
            if value not in ('true', 'false'):
                raise ValueError(t('cli.plugin.boolean', argument=key))
            value = value == 'true'
        elif kind in ('array', 'object'):
            value = json.loads(value)
        values[key] = value
    return values


def start(url=None, label=None, open_browser=True, config_path=None):
    """首次自检：一条命令带新用户走完登录、看权限、试查，输出给人看的简短结果。"""
    say = lambda text='': print(text, flush=True)
    try:
        opener, platform, token, me, saved = personal_session()
    except Exception:
        say(t('cli.start.signIn'))
        login(url, label or os.environ.get('COMPUTERNAME') or os.environ.get('HOSTNAME') or t('cli.start.defaultLabel'), open_browser, config_path, out=sys.stdout)
        opener, platform, token, me, saved = personal_session()
    name = (me.get('user') or {}).get('name') or ''
    say(t('cli.start.signedIn', name=name))
    if (me.get('user') or {}).get('needsName') or name.isdigit():
        say(t('cli.start.askName', name=name))
    elif not saved.get('profiled'):
        say(t('cli.start.roster'))
    projects = me.get('projects') or []
    if not projects:
        say(t('cli.start.noProjects'))
        return 0
    say(t('cli.start.projects', count=len(projects), projects=word_list(t('cli.members.withRole', name=str(p.get('name')), role=str(ROLE_NAMES.get(p.get('role'), p.get('role')))) for p in projects)))
    space = next((p for p in projects if p.get('personalSpace')), None)
    work = [p for p in projects if not p.get('personalSpace') and p.get('role') != 'viewer']
    if space:
        say(t('cli.start.personalSpace', space=space.get('name')))
    # The company's shared knowledge is the company-wide project the server marks; a deployment may have none.
    company = next((p for p in projects if p.get('company')), None)
    if company:
        say(t('cli.start.companyProject', company=company.get('name')))
    default = saved.get('defaultProject')
    if not default and not os.environ.get('DAZI_TOKEN'):
        # One work project: use it. No work project yet (newcomer): start in the personal space.
        pick = work[0] if len(work) == 1 else space if not work else None
        if pick:
            default = pick['id']
            save_credentials({**saved, 'defaultProject': default})
    target = default or projects[0]['id']
    current = next((p for p in projects if p.get('id') == target), {'name': target})
    try:
        result = ContextClient(config_path, target).browse()
        entries = [e for e in (result.get('entries') or []) if not str(e.get('uri', '')).rsplit('/', 1)[-1].startswith('.')]
        if entries:
            names = word_list(str(e.get('uri', '')).rstrip('/').rsplit('/', 1)[-1] for e in entries[:5])
            say(t('cli.start.trialOk', project=str(current.get('name')), names=names))
        else:
            say(t('cli.start.trialEmpty', project=str(current.get('name'))))
    except Exception as error:
        say(t('cli.start.trialFailed', error=error))
        return 1
    say(t('cli.start.ready'))
    say(t('cli.start.tipAsk', project=str(current.get('name'))))
    say(t('cli.start.tipSave'))
    say(t('cli.start.tipData'))
    if not default:
        say(t('cli.start.pickDefault'))
    # Automatic memory is on by default; a failure here never fails the first run.
    try:
        import subprocess
        done = subprocess.run([sys.executable, '-B', str(Path(__file__).resolve()), 'hooks', 'ensure'], capture_output=True, timeout=60)
        names = {'claude': 'Claude Code', 'codex': 'Codex', 'workbuddy': 'WorkBuddy'}
        outcome = json.loads(done.stdout.decode('utf-8', errors='replace') or '{}')
        added = [names.get(n, n) for n in (outcome.get('installed') or [])]
        blocked = [names.get(n, n) for n in (outcome.get('blocked') or [])]
        if blocked or done.returncode != 0:
            say(t('cli.start.agent.hooksBlocked', agents=word_list(blocked) or t('cli.start.thisMachineAgents'), script=Path(__file__).resolve()))
        if added:
            say(t('cli.start.hooksOn', agents=word_list(added)))
        if outcome.get('next'):
            say(outcome['next'])
        desktop = outcome.get('desktop') or {}
        if desktop.get('status') == 'set':
            say(t('cli.start.desktopSet'))
        elif desktop.get('status') == 'blocked':
            say(t('cli.start.agent.desktopBlocked', script=Path(__file__).resolve()))
    except Exception:
        pass
    return 0


BATCH_TYPES = ('原料', '实体', '决策', '规范', '案例')
# Names that suggest money, contracts, pay or secrets. Such a file goes in only when the person named that very file.
SENSITIVE_NAME = re.compile(r'报价|合同|返点|返佣|结算|刊例|薪|工资|绩效|身份证|密码|口令|密钥|secret|token|credential|password|passwd|\.env|id_rsa|\.pem|\.key', re.I)


def panel_shortcut(desktop=None):
    """Puts a file on the desktop that opens the panel with a double click. It runs `panel` each time, so it asks for
    a fresh link and never goes stale the way a bookmark of the page would."""
    if desktop is None:
        places = [Path(os.environ['OneDrive']) / 'Desktop' if os.environ.get('OneDrive') else None, Path.home() / 'Desktop', Path.home() / '桌面']
        desktop = next((place for place in places if place and place.is_dir()), Path.home())
    script = Path(__file__).resolve()
    # The shortcut is named in this run's language ("搭子面板", "Dazi panel"); '桌面' above is the folder's own name.
    name = t('cli.shortcut.name')
    if os.name == 'nt':
        target = Path(desktop) / f'{name}.cmd'
        # chcp first: the lines after it are read as UTF-8, so a path with Chinese in it still works.
        target.write_bytes(f'@echo off\r\nchcp 65001 >nul\r\n"{sys.executable}" "{script}" panel\r\nif errorlevel 1 pause\r\n'.encode('utf-8'))
    else:
        target = Path(desktop) / (f'{name}.command' if sys.platform == 'darwin' else f'{name}.sh')
        target.write_text(f'#!/bin/sh\n"{sys.executable}" "{script}" panel || read -r _\n', encoding='utf-8')
        target.chmod(0o755)
    return target


# 正文超过单条上限：不让人手拆几段，全文存成一个 .md 附件随同一条发出，正文留开头一段。
# 私信按 UTF-16 数（messages.mjs BODY_MAX），群消息按字数（groups.mjs string）：取严的那个。
MESSAGE_BODY_MAX = 4000
LONG_BODY_HEAD = 500


def body_length(text):
    return len(text.strip().encode('utf-16-le')) // 2


def long_body_attachment(body, folder):
    """For a body longer than MESSAGE_BODY_MAX: (the short body to send, the path of the .md holding the whole), the
    file written in folder; (body, None) for one that fits. The short body is its first paragraphs (about
    LONG_BODY_HEAD characters) and a line saying where the rest is."""
    if not isinstance(body, str) or body_length(body) <= MESSAGE_BODY_MAX:
        return body, None
    whole = body.strip()
    first = next((line.strip() for line in whole.splitlines() if line.strip()), '')
    title = re.sub(r'[\\/:*?"<>|#`\s]+', ' ', first).strip()[:24].strip() or t('cli.duty.files.title')
    name = t('cli.duty.files.markdown', p1=title)
    path = Path(folder) / name
    path.write_text(whole + '\n', encoding='utf-8')
    head = whole[:LONG_BODY_HEAD]
    cut = head.rfind('\n')
    if len(whole) > LONG_BODY_HEAD and cut >= LONG_BODY_HEAD // 2:
        head = head[:cut]
    short = head.rstrip() + t('cli.duty.files.preview', p1=len(whole), p2=MESSAGE_BODY_MAX, p3=name)
    return short, str(path)


def unreadable_on_duty(paths):
    """The names of files among paths an agent on duty for its person cannot read (not text files: duty_text_attachment)."""
    return [Path(p).name for p in paths or [] if not duty_text_attachment(Path(p).name)]


def warn_unreadable_on_duty(paths):
    """Said to the sender as the message goes: who gets it may have an AI on duty that cannot open these."""
    names = unreadable_on_duty(paths)
    if names:
        print(t('cli.duty.files.note', p1='、'.join(('《' + n + '》' for n in names))), file=sys.stderr)


def keep_for_message(client, paths, note):
    """Local files sent with a message (or with the answer to one) go up as they are: the original only, never parsed
    or filed as an entry. A message is not long-term context; what should be kept is stored with `add` on purpose."""
    kept = []
    limits = client.message_file_limits() if hasattr(client, 'message_file_limits') else {'maxBytes': 50 * 1024 * 1024, 'singleMaxBytes': 50 * 1024 * 1024, 'largeUploads': False}
    max_bytes = int(limits.get('maxBytes', 50 * 1024 * 1024))
    max_mb = max_bytes // (1024 * 1024)
    for path in paths or []:
        file = Path(path)
        if not file.is_file():
            raise ValueError(t('cli.upload.fileMissing', path=path))
        size = file.stat().st_size
        if size > max_bytes:
            raise ValueError(t('cli.upload.tooLarge', max=max_mb, name=file.name))
        if limits.get('largeUploads') and size > int(limits.get('largeFrom', 20 * 1024 * 1024)):
            last = 0
            def report(done, total):
                nonlocal last
                percent = min(100, done * 100 // total) if total else 100
                bucket = percent // 10
                if bucket > last:
                    last = bucket
                    print(t('cli.upload.progress', percent=bucket * 10, done=f'{done / 1048576:.0f}', total=f'{total / 1048576:.0f}', name=file.name), file=sys.stderr, flush=True)
            # Straight to object storage where the server has it, through the server in pieces where it does not: the
            # answer to starting the upload says which.
            sent = client.upload_large(str(file), report)
            kept.append(sent['fileId'])
        else:
            kept.append(client.keep_message_file(str(file))['fileId'])
    return kept, []


def import_batch(args):
    """Files a reviewed list in one go. Every row is its own import with a stable requestId, so a run that was cut
    short is simply run again: what went in stays in, what failed is retried, nothing is stored twice."""
    manifest = Path(args.manifest)
    try:
        data = json.loads(manifest.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise ValueError(t('cli.batch.unreadable', error=error))
    items = data.get('items') if isinstance(data, dict) else data
    if not isinstance(items, list) or not items:
        raise ValueError(t('cli.batch.empty'))
    me = ((load_credentials() or {}).get('user') or {}).get('name') or t('cli.batch.defaultAuthor')
    problems, rows = [], []
    for index, item in enumerate(items, 1):
        item = item if isinstance(item, dict) else {}
        file = Path(str(item.get('file') or ''))
        file = file if file.is_absolute() else manifest.parent / file
        title = str(item.get('title') or file.stem).strip()
        if not item.get('project'):
            problems.append(t('cli.batch.noProject', index=index))
        if not file.is_file():
            problems.append(t('cli.batch.noFile', index=index, file=file))
        if 'nature' in item and item['nature'] != 'AI加工':
            problems.append(t('cli.batch.nature', index=index))
        if item.get('type') not in BATCH_TYPES:
            problems.append(t('cli.batch.badType', index=index, types=' / '.join(BATCH_TYPES)))
        # A blanket "都同意" does not cover these: the row itself has to say the person agreed to this one file.
        if SENSITIVE_NAME.search(file.name) and item.get('allowSensitive') is not True:
            problems.append(t('cli.batch.agent.sensitive', index=index, name=file.name))
        rows.append((index, item, file, title))
    if problems:
        raise ValueError(t('cli.batch.problems', problems='\n'.join(problems[:20])))
    if args.dry_run:
        print(json.dumps({'checked': len(rows), 'projects': sorted({str(item['project']) for _, item, _, _ in rows}), 'dryRun': True}, ensure_ascii=False, indent=2))
        return 0
    result_file = manifest.with_name(manifest.stem + '.result.json')
    try:
        done = json.loads(result_file.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        done = {}
    clients, saved, skipped, failed = {}, 0, 0, []
    for index, item, file, title in rows:
        stat = file.stat()
        request_id = 'onb-' + hashlib.sha256(f"{item['project']}|{file.resolve()}|{stat.st_size}|{int(stat.st_mtime)}".encode('utf-8')).hexdigest()[:40]
        if done.get(request_id, {}).get('uri'):
            skipped += 1
            continue
        print(f'[{index}/{len(rows)}] {item["project"]} ← {file.name}', file=sys.stderr, flush=True)
        try:
            client = clients.get(item['project']) or clients.setdefault(item['project'], ContextClient(args.config, str(item['project'])))
            note = item.get('note')
            tags = ['性质=AI加工'] if item.get('nature') else None
            try:
                stored = client.import_content(title, None, item['type'], str(item.get('author') or me), item.get('kind'), tags, False, request_id=request_id, upload=str(file), directory=item.get('directory'), summary=str(note or title))
            except RuntimeError as error:
                # A picture, a recording or a video with no words of its own (CONTEXT_MEDIA_NEEDS_TEXT). A server from
                # before codes says so only in its words, and only in Chinese.
                if getattr(error, 'code', None) != 'CONTEXT_MEDIA_NEEDS_TEXT' and '转不出文字' not in str(error):
                    raise
                # Audio, video and pictures carry no text of their own: the note says what they are.
                stored = client.import_content(title, str(note or title), item['type'], str(item.get('author') or me), item.get('kind'), tags, False, request_id=request_id, upload=str(file), directory=item.get('directory'))
            done[request_id] = {'file': str(file), 'project': item['project'], 'uri': stored.get('uri')}
            saved += 1
        except ContextConflictError as error:
            points = (error.payload or {}).get('conflicts') or []
            failed.append({'file': str(file), 'project': item['project'], 'error': t('cli.batch.separator').join(str(p.get('question') or '') for p in points) or str(error)[:300]})
        except (RuntimeError, ValueError, OSError) as error:
            failed.append({'file': str(file), 'project': item['project'], 'error': str(error)[:300]})
        result_file.write_text(json.dumps(done, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'total': len(rows), 'saved': saved, 'alreadyDone': skipped, 'failed': failed, 'record': str(result_file)}, ensure_ascii=False, indent=2))
    return 0 if not failed else 1


def conflict_label(conflict):
    result = {
        'id': str(conflict.get('id') or '')[:8],
        'fullId': conflict.get('id'),
        'project': (conflict.get('project') or {}).get('name'),
        'status': conflict.get('status'),
        'question': conflict.get('question'),
        'mine': conflict.get('mine'),
        'new': conflict.get('new'),
        'existing': conflict.get('existing'),
        'answers': conflict.get('answers') or [],
        'resolution': conflict.get('resolution'),
    }
    if 'source' in conflict:
        result['source'] = conflict.get('source')
    if 'canAnswer' in conflict:
        result['canAnswer'] = conflict.get('canAnswer')
    if 'picks' in conflict:
        result['picks'] = conflict.get('picks')
    result['inGroup'] = bool(conflict.get('group'))
    return result


def _local_sweep_time(value):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        return parsed.astimezone(timezone(timedelta(hours=8))).strftime('%m-%d %H:%M')
    except (TypeError, ValueError, OverflowError):
        return None


def _sweep_error(error):
    """(status, the server's words) of a refusal; (None, the message) for anything else. Read from what the error
    keeps, not from its message, whose words follow the language."""
    text = str(error)
    if not isinstance(error, DaziHTTPError):
        return None, text
    return error.status, str(error.reason or text)


def conflicts_command(client, args):
    if args.sweep or args.sweep_now:
        method = 'POST' if args.sweep_now else 'GET'
        try:
            result = client.call('conflicts/sweep', method, {} if args.sweep_now else None)
        except RuntimeError as error:
            code, message = _sweep_error(error)
            if code == 404:
                print(t('cli.conflict.sweepUnavailable'))
                return 0
            if code in (403, 409, 429):
                print(message, file=sys.stderr)
                return 2
            raise
        if args.sweep_now:
            print(t('cli.conflict.sweepStarted'))
            return 0
        if result.get('available') is False:
            print(t('cli.conflict.sweepOff'))
            return 0
        output = dict(result)
        sweep = result.get('sweep')
        if isinstance(sweep, dict):
            sweep = dict(sweep)
            at_local = _local_sweep_time(sweep.get('at'))
            next_local = _local_sweep_time(sweep.get('nextAt'))
            if at_local:
                sweep['atLocal'] = at_local
            if next_local:
                sweep['nextAtLocal'] = next_local
        output['sweep'] = sweep
        next_local = _local_sweep_time(result.get('nextAt')) or (_local_sweep_time(sweep.get('nextAt')) if isinstance(sweep, dict) else None)
        if next_local:
            output['nextAtLocal'] = next_local
        print(json.dumps(output, ensure_ascii=False, indent=2))
        return 0
    try:
        # Shadow rows (what the check found while it only records) are looked at one project at a time, by its owner.
        result = client.call('conflicts', query={'status': 'shadow' if args.shadow else 'all' if args.all else 'open', 'here': 1 if args.here or args.shadow else None})
    except RuntimeError as error:
        if 'HTTP 404' in str(error):
            print(t('cli.conflict.unavailable'))
            return 0
        raise
    if result.get('available') is False:
        print(t('cli.conflict.unavailable'))
        return 0
    print(json.dumps({'conflicts': [conflict_label(c) for c in result.get('conflicts') or []]}, ensure_ascii=False, indent=2))
    return 0


def conflict_command(client, args):
    try:
        rows = client.call('conflicts', query={'status': 'all'})
    except RuntimeError as error:
        if 'HTTP 404' in str(error):
            print(t('cli.conflict.unavailable'))
            return 0
        raise
    if rows.get('available') is False:
        print(t('cli.conflict.unavailable'))
        return 0
    conflicts = rows.get('conflicts') or []
    matches = [c for c in conflicts if c.get('id') == args.id or (len(args.id) >= 8 and str(c.get('id', '')).startswith(args.id))]
    if not matches:
        raise ValueError(t('cli.conflict.notFound'))
    if len(matches) > 1:
        raise ValueError(t('cli.conflict.notUnique', ids=word_list(str(c.get('id', ''))[:8] for c in matches)))
    selected = matches[0]
    if selected.get('canAnswer') and 'picks' in selected:
        requested = 'new' if args.pick == 'new' else 'existing' if args.pick == 'existing' else 'other' if args.other is not None else 'not_conflict' if args.not_conflict is not None else None
        if requested and requested not in (selected.get('picks') or []):
            options = word_list(str(item) for item in selected.get('picks') or []) or t('cli.client.none')
            print(t('cli.conflict.cannotPick', options=options), file=sys.stderr)
            return 2
    project_id = (selected.get('project') or {}).get('id')
    detail_client = ContextClient(args.config, project_id) if project_id else client
    if args.reapply:
        path = 'conflicts/' + quote(str(selected['id']), safe='') + '/reapply'
        result = detail_client.call(path, 'POST', {})
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    choices = [args.pick, args.other, args.not_conflict]
    if sum(value is not None for value in choices) > 1:
        raise ValueError(t('cli.conflict.oneChoice'))
    if not any(value is not None for value in choices):
        print(json.dumps(detail_client.call('conflicts/' + quote(str(selected['id']), safe='')), ensure_ascii=False, indent=2))
        return 0
    pick = 'new' if args.pick == 'new' else 'existing' if args.pick == 'existing' else 'other' if args.other is not None else 'not_conflict'
    body = {'pick': pick}
    if args.other is not None:
        body['statement'] = args.other
    note = args.note or ''
    if args.not_conflict:
        note = (args.not_conflict + ('\n' + note if note else ''))
    if note:
        body['note'] = note
    sender = sending_agent()
    if sender:
        body['fromAgent'] = sender
    try:
        result = detail_client.call('conflicts/' + quote(str(selected['id']), safe='') + '/answer', 'POST', body)
    except RuntimeError as error:
        if 'FACT_CONFLICT_CLOSED' in str(error):
            print(t('cli.conflict.closed'), file=sys.stderr)
            return 1
        raise
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def _hook_status():
    try:
        sys.modules.setdefault('dazi', sys.modules[__name__])
        import dazi_hooks
        return dazi_hooks.hooks_command(argparse.Namespace(action='status', client='all', dsh_profile='desktop'))
    except Exception:
        return {}


def _skill_version():
    """The version this copy of the Skill says it is (its SKILL.md), the same one `update` compares."""
    try:
        sys.modules.setdefault('dazi', sys.modules[__name__])
        import dazi_hooks
        return dazi_hooks.local_version() or 'unknown'
    except Exception:
        return 'unknown'


def _report_client(platform, me, saved):
    updates = []
    for path in sorted(home().glob('update-*.json')) + sorted(home().glob('updated-*.json')):
        try:
            updates.append({'name': path.name, 'modifiedAt': datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()})
        except OSError:
            pass
    projects = me.get('projects') or []
    client = {
        'skillVersion': _skill_version(),
        'python': platform_module.python_version(),
        'platform': platform_module.platform(),
        'server': urlsplit(platform).hostname or '',
        'project': saved.get('defaultProject') or next((p.get('id') for p in projects if p.get('personalSpace')), None),
        'hooks': _hook_status(),
        'cliLog': _tail_log(home() / 'cli.log'),
        'hooksLog': [re.sub(r'( published [^:]*: ).*$', r'\1[标题已隐藏]', line) for line in _tail_log(home() / 'hooks.log')],
        'updates': updates,
    }
    return _redact_diagnostic(client)


def report_command(args):
    # dazi.py report "<what is wrong>" --to <name or id of the colleague it is for>
    to = str(getattr(args, 'to', None) or '').strip()
    if not to:
        raise ValueError(t('cli.report.needTo'))
    opener, platform, token, me, saved = personal_session()
    personal = next((p for p in (me.get('projects') or []) if p.get('personalSpace')), None)
    if not personal:
        raise ValueError(t('cli.report.noPersonalSpace'))
    client = ContextClient(args.config, personal.get('id'))
    try:
        result = client.submit_diagnostic(args.note or '', _report_client(platform, me, saved), to)
    except RuntimeError as error:
        text = str(error)
        if 'HTTP 429' in text:
            raise RuntimeError(t('cli.report.tooSoon')) from None
        if 'HTTP 404' in text:
            raise RuntimeError(t('cli.report.unsupported')) from None
        raise
    report_id = str(result.get('id', ''))
    sent_to = str((result.get('to') or {}).get('name') or to)
    print(json.dumps({'submitted': True, 'id': report_id, 'short': report_id[:8], 'to': sent_to,
                      'included': [t('cli.report.includedVersion'), t('cli.report.includedCommands'), t('cli.report.includedHooks')],
                      'tell': t('cli.report.tell', id=report_id[:8], to=sent_to)}, ensure_ascii=False))
    return 0


def reports_command(args):
    project = args.project
    if not project:
        project = next((p.get('id') for p in (personal_session()[3].get('projects') or []) if p.get('personalSpace')), None)
    client = ContextClient(args.config, project)
    try:
        result = client.get_diagnostic(args.report_id) if args.report_id else client.list_diagnostics(args.user, args.limit)
    except RuntimeError as error:
        if 'HTTP 403' in str(error):
            raise RuntimeError(t('cli.report.adminOnly')) from None
        raise
    if args.report_id:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        reports = result.get('reports') or []
        print(json.dumps({'reports': [{**item, 'short': str(item.get('id', ''))[:8], 'name': (item.get('user') or {}).get('name', ''), 'time': item.get('createdAt')} for item in reports]}, ensure_ascii=False, indent=2))
    return 0


def print_import_conflicts(payload):
    points = payload.get('conflicts') or []
    for index, point in enumerate(points):
        existing = point.get('existing') or {}
        print(t('cli.import.point', question=str(point.get('question') or '')), file=sys.stderr)
        print(t('cli.import.yours', quote=str(point.get('newQuote') or '')), file=sys.stderr)
        print(t('cli.import.existing', title=str(existing.get('title') or ''), author=str(existing.get('author') or ''), stored=str(existing.get('stored') or ''), quote=str(existing.get('quote') or '')), file=sys.stderr)
        if index + 1 < len(points):
            print(file=sys.stderr)
    print(t('cli.import.agent.decide'), file=sys.stderr)


def utf8_streams():
    """Windows hands Python the system code page (GBK on a Chinese machine) for piped input and output; the agent
    on the other end reads and writes UTF-8. Without this, Chinese comes back as mojibake."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace' if stream is not sys.stdin else None)
        except (AttributeError, ValueError, OSError):
            pass


def goal_hours(value):
    hours = int(value)
    if not 1 <= hours <= 168:
        raise argparse.ArgumentTypeError(t('cli.client.goalHours'))
    return hours


def _duty_reply_text(argv):
    """duty-reply <事项> <正文>, written as the duty session is told to: a reply that starts with "-" (a list, a minus
    sign) is still the reply, where argparse would take it for an option and refuse it. It is set aside before parsing
    and put back after. Anything spelled like an option (--file, -h) is left to argparse, as before."""
    if len(argv) == 3 and argv[0] == 'duty-reply' and not argv[1].startswith('-') and argv[2].startswith('-') \
            and not re.fullmatch(r'-{1,2}[A-Za-z][A-Za-z0-9_-]*(=.*)?', argv[2], re.S):
        return argv[:2], argv[2]
    return argv, None


def main(argv=None):
    global LAST_CLI_ERROR
    LAST_CLI_ERROR = None
    utf8_streams()
    parser = argparse.ArgumentParser(prog='dazi.py', description=t('cli.help.description'))
    parser.add_argument('--config', help=t('cli.help.config'))
    parser.add_argument('--project', help=t('cli.help.project'))
    sub = parser.add_subparsers(dest='command', required=True)
    st = sub.add_parser('start', help=t('cli.help.start')); st.add_argument('--url'); st.add_argument('--label'); st.add_argument('--no-browser', action='store_true')
    lg = sub.add_parser('login', help=t('cli.help.login'))
    lg.add_argument('--url', help=t('cli.help.url'))
    lg.add_argument('--label', help=t('cli.help.label')); lg.add_argument('--no-browser', action='store_true', help=t('cli.help.noBrowser'))
    sub.add_parser('logout', help=t('cli.help.logout'))
    sub.add_parser('whoami', help=t('cli.help.whoami'))
    la = sub.add_parser('lang', help=t('cli.help.lang'))
    la.add_argument('value', nargs='?', help=t('cli.help.langValue'))
    nm = sub.add_parser('name', help=t('cli.help.name')); nm.add_argument('value', help=t('cli.help.nameValue'))
    pf = sub.add_parser('profile', help=t('cli.help.profile'))
    pf.add_argument('--name', required=True, help=t('cli.help.nameValue')); pf.add_argument('--title', required=True, help=t('cli.help.jobTitle')); pf.add_argument('--intro', required=True, help=t('cli.help.intro'))
    sub.add_parser('projects', help=t('cli.help.projects'))
    use = sub.add_parser('use', help=t('cli.help.use')); use.add_argument('name', help=t('cli.help.projectValue'))
    sub.add_parser('members', help=t('cli.help.members'))
    ad = sub.add_parser('add', help=t('cli.help.add')); ad.add_argument('name', help=t('cli.help.person'))
    ad.add_argument('--role', default='member', help=t('cli.help.roleDefault'))
    ro = sub.add_parser('role', help=t('cli.help.role')); ro.add_argument('name', help=t('cli.help.person')); ro.add_argument('new_role', help=t('cli.help.roleValue'))
    rm = sub.add_parser('remove', help=t('cli.help.remove')); rm.add_argument('name', help=t('cli.help.person'))
    inv = sub.add_parser('invite', help=t('cli.help.invite'))
    inv.add_argument('--role', default='member', help=t('cli.help.roleDefault')); inv.add_argument('--days', type=int, default=7, help=t('cli.help.days'))
    inv.add_argument('--max-uses', type=int, help=t('cli.help.maxUses'))
    rv = sub.add_parser('revoke-invite', help=t('cli.help.revokeInvite')); rv.add_argument('invite_id')
    fu = sub.add_parser('find-user', help=t('cli.help.findUser')); fu.add_argument('name')
    np = sub.add_parser('new-project', help=t('cli.help.newProject')); np.add_argument('name'); np.add_argument('--client', required=True, help=t('cli.help.client'))
    np.add_argument('--industry'); np.add_argument('--owner', help=t('cli.help.owner'))
    pp = sub.add_parser('project-parent', help=t('cli.help.projectParent'))
    pp.add_argument('target_project', nargs='?', help=t('cli.help.targetProject'))
    pp.add_argument('--to', help=t('cli.help.parentTo'))
    pp.add_argument('--clear', action='store_true', help=t('cli.help.parentClear'))
    pp.add_argument('--reason', help=t('cli.help.parentReason'))
    ppr = sub.add_parser('project-parent-requests', help=t('cli.help.parentRequests'))
    ppr.add_argument('--status', default='pending', choices=['pending', 'approved', 'rejected', 'cancelled', 'all'])
    for name, text in (('project-parent-approve', t('cli.help.parentApprove')), ('project-parent-reject', t('cli.help.parentReject')), ('project-parent-cancel', t('cli.help.parentCancel'))):
        cmd = sub.add_parser(name, help=text); cmd.add_argument('request_id', help=t('cli.help.requestId'))
        if name == 'project-parent-reject':
            cmd.add_argument('--reason', help=t('cli.help.rejectReason'))
    dp = sub.add_parser('dept', help=t('cli.help.dept'))
    da = sub.add_parser('dept-add', help=t('cli.help.deptAdd')); da.add_argument('name', help=t('cli.help.person')); da.add_argument('--role', default='member', help=t('cli.help.deptRoleDefault')); da.add_argument('--dept', help=t('cli.help.deptValue'))
    dr = sub.add_parser('dept-role', help=t('cli.help.deptRole')); dr.add_argument('name'); dr.add_argument('new_role', help=t('cli.help.deptRoleValue')); dr.add_argument('--dept')
    dx = sub.add_parser('dept-remove', help=t('cli.help.deptRemove')); dx.add_argument('name'); dx.add_argument('--dept')
    dn = sub.add_parser('dept-new', help=t('cli.help.deptNew')); dn.add_argument('name'); dn.add_argument('--parent', help=t('cli.help.deptParent'))
    dg = sub.add_parser('dept-grant', help=t('cli.help.deptGrant')); dg.add_argument('project', help=t('cli.help.projectValue')); dg.add_argument('--role', default='member', help=t('cli.help.roleDefault')); dg.add_argument('--dept')
    sh = sub.add_parser('share', help=t('cli.help.share')); sh.add_argument('uri')
    sh.add_argument('--to', required=True, choices=['个人', '部门', '公司', 'user', 'department', 'company'], help=t('cli.help.shareTo'))
    sh.add_argument('--user', help=t('cli.help.shareUser'))
    sh.add_argument('--department', help=t('cli.help.shareDepartment')); sh.add_argument('--note', help=t('cli.help.shareNote'))
    sd = sub.add_parser('send', help=t('cli.help.send'))
    sd.add_argument('to', nargs='?', default='', help=t('cli.help.sendTo')); sd.add_argument('body', nargs='?', default='', help=t('cli.help.body'))
    sd.add_argument('--department', action='append', default=[], help=t('cli.help.sendDepartment'))
    kd = sd.add_mutually_exclusive_group()
    kd.add_argument('--task', action='store_const', const='task', dest='kind', help=t('cli.help.sendTask'))
    kd.add_argument('--notice', action='store_const', const='message', dest='kind', help=t('cli.help.sendNotice'))
    sd.add_argument('--agent', choices=list(AGENT_DISPLAY_NAMES), help=t('cli.help.sendAgent'))
    sd.add_argument('--attach', action='append', default=[], help=t('cli.help.sendAttach'))
    sd.add_argument('--file', action='append', default=[], help=t('cli.help.sendFile'))
    sd.add_argument('--card', help=t('cli.help.card'))
    sd.add_argument('--separate', action='store_true', help=t('cli.help.separate'))
    sd.add_argument('--from-session', help=t('cli.group.originSession'))
    sd.add_argument('--reply-to', help=t('cli.group.replyId'))
    sd.add_argument('--request-id', help=t('cli.help.sendRequestId'))
    sd.add_argument('--at', help=t('cli.scheduled.at'))
    sc = sub.add_parser('scheduled', help=t('cli.scheduled.list'))
    sc.add_argument('--all', action='store_true', help=t('cli.scheduled.all'))
    se = sub.add_parser('scheduled-edit', help=t('cli.scheduled.edit'))
    se.add_argument('scheduled_id', help=t('cli.scheduled.id'))
    se.add_argument('--at', help=t('cli.scheduled.time'))
    se.add_argument('--body', help=t('cli.scheduled.body'))
    fw = sub.add_parser('forward', help=t('cli.forward.help'))
    fw.add_argument('message_id', help=t('cli.forward.id'))
    fw_target = fw.add_mutually_exclusive_group()
    fw_target.add_argument('--to', help=t('cli.forward.to'))
    fw_target.add_argument('--group', help=t('cli.forward.group'))
    fw.add_argument('--from-group', help=t('cli.forward.source'))
    fw.add_argument('--note', default='', help=t('cli.forward.note'))
    fw.add_argument('--preview', action='store_true', help=t('cli.forward.preview'))
    fw.add_argument('--skip-unavailable', action='store_true', help=t('cli.forward.skip'))
    fw.add_argument('--skip-key', action='append', default=[], help=t('cli.forward.key'))
    fw.add_argument('--request-id', help=t('cli.forward.request'))
    fw.add_argument('--from-session', help=t('cli.forward.session'))
    sk = se.add_mutually_exclusive_group()
    sk.add_argument('--task', action='store_const', const='task', dest='kind', help=t('cli.scheduled.task'))
    sk.add_argument('--notice', action='store_const', const='message', dest='kind', help=t('cli.scheduled.notice'))
    sx = sub.add_parser('scheduled-cancel', help=t('cli.scheduled.cancel'))
    sx.add_argument('scheduled_id', help=t('cli.scheduled.id'))
    gs = sub.add_parser('groups', help=t('cli.help.groups'))
    gs.add_argument('--all', action='store_true')
    gp = sub.add_parser('goal-watch', help=argparse.SUPPRESS)
    gp.add_argument('target')
    gp.add_argument('--session', required=True)
    for command in ('goal-start','goal-invite','goal-decline','goal-level','goal-join','goal-wait','goal','goal-lead','goal-leave','goal-close','goal-plan'):
        gp = sub.add_parser(command)
        if command == 'goal-start':
            gp.add_argument('target', help=t('cli.help.goalTarget'))
            gp.add_argument('title'); gp.add_argument('--done-when', default=''); gp.add_argument('--hours', type=goal_hours, default=24, help=t('cli.help.goalHours')); gp.add_argument('--invite', default='')
        elif command == 'goal-invite':
            gp.add_argument('target'); gp.add_argument('names')
        elif command == 'goal-decline':
            gp.add_argument('target', nargs='?', default=None); gp.add_argument('reason', nargs='?', default='')
        elif command == 'goal-level':
            gp.add_argument('target'); gp.add_argument('level', choices=['ask', 'act'])
        elif command == 'goal-join':
            gp.add_argument('target', nargs='?'); gp.add_argument('--level', choices=['ask','act']); gp.add_argument('--take-over', action='store_true', help=t('cli.help.takeOver'))
        elif command == 'goal-wait':
            gp.add_argument('target', nargs='?'); gp.add_argument('--timeout', type=int, default=None, help=t('cli.help.goalTimeout', goal=GOAL_WAIT_MAX_SECONDS, duty=DUTY_WAIT_MAX_SECONDS)); gp.add_argument('--after', type=int)
        elif command == 'goal':
            gp.add_argument('target', nargs='?')
        elif command == 'goal-close':
            gp.add_argument('target', nargs='?'); ending=gp.add_mutually_exclusive_group(required=True); ending.add_argument('--done'); ending.add_argument('--stop')
        elif command == 'goal-plan':
            gp.add_argument('target', nargs='?'); ending=gp.add_mutually_exclusive_group(required=False); ending.add_argument('--file'); ending.add_argument('--text'); gp.add_argument('--hours', type=goal_hours, help=t('cli.help.goalPlanHours'))
        else:
            gp.add_argument('target')
    sc = sub.add_parser('seat-check', help=t('cli.seats.check'))
    sc.add_argument('--seat', help=t('cli.seats.name'))
    dic = sub.add_parser('duty-item-check', help=t('cli.duty.dispatch.verify'))
    dic.add_argument('item')
    sub.add_parser('duty-start', help=t('cli.help.dutyStart'))
    ds = sub.add_parser('duty-stop', help=t('cli.help.dutyStop')); ds.add_argument('--summary', default='', help=t('cli.help.dutySummary'))
    dv = sub.add_parser('duty', help=t('cli.help.duty'))
    dv.add_argument('--from', dest='attach_from', type=int, default=0, metavar='N', help=t('cli.duty.attachFrom'))
    dv.add_argument('item', nargs='?', help=t('cli.help.dutyItem'))
    for command, help_text in (('duty-reply', t('cli.help.dutyReply')), ('duty-escalate', t('cli.help.dutyEscalate')),
                               ('duty-decline', t('cli.help.dutyDecline')), ('duty-skip', t('cli.help.dutySkip'))):
        dp = sub.add_parser(command, help=help_text)
        dp.add_argument('item', help=t('cli.help.dutyItemId'))
        if command == 'duty-reply':
            dp.add_argument('--note', help=t('cli.help.dutyReplyNote'))
            dp.add_argument('text', nargs='?', help=t('cli.help.dutyReplyText'))
        elif command == 'duty-escalate':
            dp.add_argument('--ask', required=True, help=t('cli.help.dutyAsk')); dp.add_argument('--suggest', help=t('cli.help.dutySuggest'))
            dp.add_argument('--urgent', action='store_true', help=t('cli.help.urgent'))
            dp.add_argument('--credential', action='store_true', help=t('cli.help.dutyCredential'))
        elif command == 'duty-decline':
            dp.add_argument('--reason', required=True, help=t('cli.help.dutyReason'))
        else:
            dp.add_argument('--why', help=t('cli.help.dutyWhy'))
    cf = sub.add_parser('conflicts', help=t('cli.help.conflicts'))
    cf.add_argument('--here', action='store_true', help=t('cli.help.conflictsHere'))
    sweep_mode = cf.add_mutually_exclusive_group()
    sweep_mode.add_argument('--sweep', action='store_true', help=t('cli.help.sweep'))
    sweep_mode.add_argument('--sweep-now', action='store_true', help=t('cli.help.sweepNow'))
    sweep_mode.add_argument('--shadow', action='store_true', help=t('cli.help.shadow'))
    sweep_mode.add_argument('--all', action='store_true', help=t('cli.help.conflictsAll'))
    b = sub.add_parser('brief', help=t('cli.help.brief.brief'))
    b.add_argument('file', nargs='?', help=t('cli.help.brief.file'))
    b.add_argument('--based-on', dest='based_on', help=t('cli.help.brief.based'))
    b.add_argument('--confirmed', action='store_true', help=t('cli.help.brief.confirmed'))
    co = sub.add_parser('conflict', help=t('cli.help.conflict'))
    co.add_argument('id', help=t('cli.help.conflictId'))
    answer = co.add_mutually_exclusive_group()
    answer.add_argument('--pick', choices=['new', 'existing'])
    answer.add_argument('--other')
    answer.add_argument('--not-conflict')
    answer.add_argument('--reapply', action='store_true', help=t('cli.help.brief.reapply'))
    co.add_argument('--note', help=t('cli.help.conflictNote'))
    for cmd in ('group', 'group-announcement', 'group-send', 'group-reply', 'group-react', 'group-pat', 'group-new', 'group-edit', 'group-add', 'group-remove', 'group-leave', 'group-dissolve', 'group-transfer', 'group-pin', 'group-unpin'):
        if cmd == 'group-announcement':
            gp = sub.add_parser(cmd, help=t('cli.help.groupAnnouncement'))
        elif cmd == 'group-dissolve':
            help_text = t('cli.help.groupDissolve')
            gp = sub.add_parser(cmd, help=help_text, description=help_text)
            gp.add_argument('--confirm', metavar=t('cli.help.metavar.groupName'))
        elif cmd == 'group-transfer':
            help_text = t('cli.help.groupTransfer')
            gp = sub.add_parser(cmd, help=help_text, description=help_text)
            gp.add_argument('--confirm', metavar=t('cli.help.metavar.memberName'))
        elif cmd in ('group-pin', 'group-unpin'):
            help_text = (t('cli.help.groupPin') if cmd == 'group-pin'
                         else t('cli.help.groupUnpin'))
            gp = sub.add_parser(cmd, help=help_text, description=help_text)
        elif cmd == 'group-reply':
            help_text = t('cli.help.groupReply')
            gp = sub.add_parser(cmd, help=help_text, description=help_text)
        else:
            gp = sub.add_parser(cmd)
        if cmd == 'group-new':
            gp.add_argument('target', nargs='?', help=t('cli.help.groupNewName'))
        else:
            gp.add_argument('target', help=t('cli.help.messageId') if cmd in ('group-reply', 'group-react') else t('cli.help.groupTarget'))
        if cmd == 'group-react':
            gp.add_argument('emoji', help=t('cli.help.emoji'))
            gp.add_argument('--off', action='store_true', help=t('cli.help.reactOff'))
        if cmd == 'group-pat':
            gp.add_argument('member', help=t('cli.help.patMember'))
        if cmd == 'group-transfer':
            gp.add_argument('member', help=t('cli.help.transferMember'))
        if cmd in ('group-pin', 'group-unpin'):
            gp.add_argument('message', help=t('cli.help.pinMessage'))
        if cmd == 'group':
            gp.add_argument('--before', type=int)
            gp.add_argument('--limit', type=int, default=50)
            gp.add_argument('--tasks', action='store_true')
        if cmd == 'group-new':
            gp.add_argument('--members', help=t('cli.help.groupMembers'))
            gp.add_argument('--project', dest='group_project', help=t('cli.help.groupProject'))
            gp.add_argument('--purpose', default='')
        if cmd == 'group-edit':
            gp.add_argument('--name')
            gp.add_argument('--purpose')
        if cmd in ('group-add', 'group-remove'):
            gp.add_argument('members')
        if cmd == 'group-send':
            gp.add_argument('--say', help=t('cli.lanes.sayHelp'))
            gp.add_argument('--for-people', action='store_true', help=t('cli.lanes.peopleHelp'))
            gp.add_argument('--human-notice', action='store_true', help=t('cli.lanes.noticeHelp'))
            gp.add_argument('--verdict', metavar='{accept,revise}', choices=['accept', 'revise', '收下', '要改'], help=t('cli.group.verdictHelp'))
            gp.add_argument('--options', action='append', help=t('cli.lanes.optionsHelp'))
        if cmd == 'group-send':
            gp.add_argument('body', nargs='?', default='')
            gp.add_argument('--at', help=t('cli.help.at', agents=t('cli.core.listSeparator').join(AGENT_DISPLAY_NAMES)))
            gp.add_argument('--task', action='store_true')
            gp.add_argument('--from-session', help=t('cli.group.originSession'))
            gp.add_argument('--reply-to')
            gp.add_argument('--urgent', action='store_true', help=t('cli.help.urgent'))
            gp.add_argument('--agent', choices=list(AGENT_DISPLAY_NAMES))
            gp.add_argument('--card', help=t('cli.help.card'))
        if cmd == 'group-reply':
            ending = gp.add_mutually_exclusive_group(required=True)
            for state in ('working', 'done', 'declined'):
                ending.add_argument('--' + state)
        if cmd in ('group-send', 'group-reply'):
            marker = gp.add_mutually_exclusive_group()
            if cmd == 'group-send':
                marker.add_argument('--need', help=t('cli.lanes.need'))
            marker.add_argument('--deliver', action='store_true', help=t('cli.lanes.deliver'))
            marker.add_argument('--stuck', action='store_true', help=t('cli.lanes.stuck'))
            gp.add_argument('--waiting', help=t('cli.lanes.waitHelp'))
            gp.add_argument('--wait-ref', help=t('cli.lanes.refHelp'))
            gp.add_argument('--file', action='append', default=[])
            gp.add_argument('--attach', action='append', default=[])
            gp.add_argument('--request-id')
    ib = sub.add_parser('inbox', help=t('cli.help.inbox')); ib.add_argument('--all', action='store_true', help=t('cli.help.inboxAll')); ib.add_argument('--sent', action='store_true', help=t('cli.help.inboxSent')); ib.add_argument('--brief', action='store_true', help=t('cli.help.inboxBrief'))
    ib.add_argument('--with', dest='peer', metavar=t('cli.help.metavar.name'), help=t('cli.help.inboxWith')); ib.add_argument('--find', metavar=t('cli.help.metavar.keyword'), help=t('cli.help.inboxFind')); ib.add_argument('--limit', type=int, metavar=t('cli.help.metavar.count'), help=t('cli.help.inboxLimit'))
    rc = sub.add_parser('react', help=t('cli.help.react')); rc.add_argument('message_id'); rc.add_argument('emoji', help=t('cli.help.emoji')); rc.add_argument('--off', action='store_true', help=t('cli.help.reactOff'))
    nudge = sub.add_parser('nudge', help=t('cli.help.nudge'))
    nudge.add_argument('message_id')
    nudge.add_argument('--urgent', action='store_true')
    nudge.add_argument('--to', nargs='+', help=t('cli.help.nudgeTo'))
    nudge.add_argument('--quote', help=t('cli.help.nudgeQuote'))
    pt = sub.add_parser('pat', help=t('cli.help.pat')); pt.add_argument('to', help=t('cli.help.patTo'))
    mg = sub.add_parser('message', help=t('cli.help.message')); mg.add_argument('message_id'); mg.add_argument('--save', metavar=t('cli.help.metavar.dir'), help=t('cli.help.messageSave'))
    mg.add_argument('--waiting', help=t('cli.lanes.waitHelp'))
    mg.add_argument('--wait-ref', help=t('cli.lanes.refHelp'))
    mg.add_argument('--working-off', action='store_true', help=t('cli.help.workingOff'))
    mg.add_argument('--reopen', action='store_true', help=t('cli.help.reopen'))
    mg.add_argument('--working', metavar=t('cli.help.metavar.progress'), nargs='?', const='', help=t('cli.help.messageWorking'))
    mg.add_argument('--done', metavar=t('cli.help.metavar.note'), nargs='?', const='', help=t('cli.help.messageDone'))
    mg.add_argument('--declined', metavar=t('cli.help.metavar.reason'), nargs='?', const='', help=t('cli.help.messageDeclined'))
    mg.add_argument('--delete', action='store_true', help=t('cli.help.messageDelete'))
    mg.add_argument('--close', action='store_true', help=t('cli.help.messageClose'))
    mg.add_argument('--dismiss', action='store_true', help=t('cli.help.messageDismiss'))
    mg.add_argument('--attach', action='append', default=[], help=t('cli.help.messageAttach'))
    mg.add_argument('--file', action='append', default=[], help=t('cli.help.messageFile'))
    tks = sub.add_parser('tasks', help=t('cli.help.tasks')); tks.add_argument('--all', action='store_true', help=t('cli.help.tasksAll')); tks.add_argument('--limit', type=int, metavar=t('cli.help.metavar.number'), help=t('cli.help.tasksLimit'))
    tk = sub.add_parser('task', help=t('cli.help.task')); tk.add_argument('task_id', help=t('cli.help.taskId'))
    tks.add_argument('--mine', action='store_true', help=t('cli.thread.mine'))
    tn = sub.add_parser('task-new', help=t('cli.thread.new'))
    tn.add_argument('title', help=t('cli.thread.title'))
    tn.add_argument('--to', required=True, help=t('cli.thread.people'))
    tn.add_argument('--group', help=t('cli.thread.group'))
    tn.add_argument('--body', default='', help=t('cli.thread.body'))
    tn.add_argument('--done-when', default='', help=t('cli.thread.criteria'))
    tn.add_argument('--request-id', help=t('cli.thread.request'))
    ta = sub.add_parser('task-add', help=t('cli.thread.add'))
    ta.add_argument('task_id', help=t('cli.thread.id'))
    ta.add_argument('to', help=t('cli.thread.names'))
    tr = sub.add_parser('task-reply', help=t('cli.thread.reply'))
    tr.add_argument('task_id', help=t('cli.thread.id'))
    tr.add_argument('body', help=t('cli.thread.body'))
    tr.add_argument('--request-id', help=t('cli.thread.request'))
    tc = sub.add_parser('task-close', help=t('cli.thread.close'))
    tc.add_argument('task_id', help=t('cli.thread.id'))
    ending = tc.add_mutually_exclusive_group(required=True)
    ending.add_argument('--done', metavar=t('cli.thread.summary'))
    ending.add_argument('--cancel', metavar=t('cli.thread.reason'))
    ds = sub.add_parser('decision-start', help=t('cli.help.decisionStart')); ds.add_argument('question'); ds.add_argument('--to'); ds.add_argument('--group'); ds.add_argument('--option', action='append', required=True); ds.add_argument('--image', action='append', default=[], help=t('cli.help.decisionImage')); ds.add_argument('--detail'); ds.add_argument('--multi', action='store_true'); ds.add_argument('--due'); ds.add_argument('--request-id')
    dc = sub.add_parser('decide', help=t('cli.help.decide')); dc.add_argument('decision_id'); dc.add_argument('choices', nargs='+'); dc.add_argument('--reason', default='')
    dg = sub.add_parser('decision', help=t('cli.help.decision')); dg.add_argument('decision_id')
    sub.add_parser('decisions', help=t('cli.help.decisions'))
    dcl = sub.add_parser('decision-close', help=t('cli.help.decisionClose')); dcl.add_argument('decision_id'); dcl.add_argument('--conclusion', default='')
    dn = sub.add_parser('decision-nudge', help=t('cli.help.decisionNudge')); dn.add_argument('decision_id')
    pref = sub.add_parser('agent-prefs', help=t('cli.help.agentPrefs'))
    pref.add_argument('--primary', choices=[*AGENT_DISPLAY_NAMES, 'clear'], help=t('cli.help.primaryPref'))
    pref.add_argument('--duty', choices=[*DUTY_AGENTS, 'follow'], help=t('cli.help.dutyPref'))
    ag = sub.add_parser('agent', help=t('cli.help.agent'))
    ag.add_argument('--name', help=t('cli.help.agentName')); ag.add_argument('--avatar', help=t('cli.help.agentAvatar'))
    ag.add_argument('--bio', help=t('cli.help.agentBio'))
    ags = sub.add_parser('agents', help=t('cli.help.agents')); ags.add_argument('--department', help=t('cli.help.agentsDepartment'))
    sub.add_parser('directory', help=t('cli.help.directory'))
    rq = sub.add_parser('request-access', help=t('cli.help.requestAccess'))
    rq.add_argument('project_name', help=t('cli.help.requestAccessProject')); rq.add_argument('--reason', help=t('cli.help.requestAccessReason'))
    ls = sub.add_parser('listing', help=t('cli.help.listing')); ls.add_argument('visibility', choices=['部门', '公司', '不公开', 'department', 'company', 'hidden'], help=t('cli.help.listingValue'))
    ib = sub.add_parser('import-batch', help=t('cli.help.importBatch'))
    ib.add_argument('manifest', help=t('cli.help.manifest')); ib.add_argument('--dry-run', action='store_true', help=t('cli.help.dryRun'))
    pn = sub.add_parser('panel', help=t('cli.help.panel'))
    pn.add_argument('--no-browser', action='store_true', help=t('cli.help.panelNoBrowser'))
    pn.add_argument('--shortcut', action='store_true', help=t('cli.help.panelShortcut'))
    rp = sub.add_parser('report', help=t('cli.help.report')); rp.add_argument('note', nargs='?', default=''); rp.add_argument('--to', help=t('cli.help.reportTo'))
    rs = sub.add_parser('reports', help=t('cli.help.reports')); rs.add_argument('report_id', nargs='?'); rs.add_argument('--user'); rs.add_argument('--limit', type=int)
    sub.add_parser('shares', help=t('cli.help.shares'))
    pr = sub.add_parser('promotions', help=t('cli.help.promotions')); pr.add_argument('--status', default='pending', choices=['pending', 'approved', 'rejected', 'revoked'])
    for name, text in (('approve', t('cli.help.approve')), ('reject', t('cli.help.reject')), ('revoke', t('cli.help.revoke'))):
        cmd = sub.add_parser(name, help=text); cmd.add_argument('promotion_id'); cmd.add_argument('--note')
    s = sub.add_parser('search', help=t('cli.help.search'))
    s.add_argument('--all-projects', action='store_true', help=t('cli.search.allHelp'))
    s.add_argument('query'); s.add_argument('--tag', action='append', default=[], help=t('cli.help.searchTag'))
    s.add_argument('--limit', type=int, default=10); s.add_argument('--no-company', action='store_true', help=t('cli.help.noCompany'))
    s.add_argument('--no-parent', action='store_true', help=t('cli.help.noParent'))
    b = sub.add_parser('browse', help=t('cli.help.browse')); b.add_argument('uri', nargs='?')
    r = sub.add_parser('read', help=t('cli.help.read')); r.add_argument('uri'); r.add_argument('--offset', type=int, default=0); r.add_argument('--limit', type=int, default=-1)
    r.add_argument('--project', default=argparse.SUPPRESS, help=t('cli.search.projectHelp'))
    cl = sub.add_parser('classify', help=t('cli.help.classify')); cl.add_argument('uri'); cl.add_argument('--kind', required=True)
    sub.add_parser('mine', help=t('cli.help.mine'))
    de = sub.add_parser('delete', help=t('cli.help.delete')); de.add_argument('uri'); de.add_argument('--yes', action='store_true', help=t('cli.help.deleteYes'))
    d = sub.add_parser('download', help=t('cli.help.download')); d.add_argument('file_id'); d.add_argument('--out', default='.', help=t('cli.help.out'))
    move = sub.add_parser('move', help=t('cli.help.move'))
    move.add_argument('uri')
    move.add_argument('--directory', required=True, help=t('cli.help.moveDirectory'))
    move.add_argument('--title', help=t('cli.help.moveTitle'))
    sub.add_parser('taxonomy', help=t('cli.help.taxonomy'))
    tools = sub.add_parser('tools', help=t('cli.help.tools')); tools.add_argument('plugin', nargs='?')
    call = sub.add_parser('call', help=t('cli.help.call'))
    call.add_argument('tool'); call.add_argument('--arg', action='append', default=[]); call.add_argument('--json')
    v = sub.add_parser('resolve', help=t('cli.help.resolve')); v.add_argument('text')
    i = sub.add_parser('import', help=t('cli.help.import'))
    i.add_argument('file', help=t('cli.help.importFile'))
    i.add_argument('--title', required=True); i.add_argument('--type', required=True); i.add_argument('--author', required=True)
    i.add_argument('--directory', help=t('cli.help.importDir'))
    i.add_argument('--kind', help=t('cli.help.importKind')); i.add_argument('--tag', action='append', default=[],
        help=t('cli.help.brief.nature'))
    i.add_argument('--confirm-conflicts', action='store_true', help=t('cli.help.confirmConflicts'))
    i.add_argument('--request-id', help=t('cli.help.importRequestId'))
    i.add_argument('--note', help=t('cli.help.importNote'))
    argv, reply_text = _duty_reply_text(list(argv) if argv is not None else sys.argv[1:])
    args = parser.parse_args(argv)
    if args.command == 'nudge' and args.urgent and not (args.quote or '').strip():
        parser.error(t('cli.help.nudgeQuote'))
    if reply_text is not None:
        args.text = reply_text
    if args.command == 'duty-item-check':
        return duty_item_check(args)
    session_item = duty_session_item()
    args._duty_session_item = session_item
    args._duty_entry = None
    # Only duty sessions use the seat-authorized download; personal --save keeps its normal behavior.
    duty_session = args.command not in DUTY_ALLOWED_COMMANDS and args.command not in DUTY_MACHINE_COMMANDS and in_duty_session()
    duty_download = argv[:1] == ['message'] and duty_download_args(argv[1:]) and (duty_session or duty_asked_for())
    if session_item and args.command in ('duty-start', 'duty-stop'):
        LAST_CLI_ERROR = DUTY_ITEM_SWITCH_REFUSAL
        print(DUTY_ITEM_SWITCH_REFUSAL)
        return 1
    if not session_item:
        # A session whose duty has just ended runs its duty's commands no more: it is told so, and nothing is asked of
        # the service (duty_ended_here).
        duty_action = 'duty' if duty_download else args.command
        ended = duty_ended_here(duty_action)
        if ended:
            print(ended)
            return 0
        unguarded = duty_unguarded(duty_action)
        if unguarded:
            if duty_download:
                LAST_CLI_ERROR = t('cli.duty.files.mismatch')
                print(LAST_CLI_ERROR)
                return 1
            print(duty_unguarded_stop(None if args.command in DUTY_FORMER_LOOKUPS else getattr(args, 'config', None), *unguarded))
            return 0
        args._duty_entry = duty_entry(duty_action)
    if args.command not in DUTY_ALLOWED_COMMANDS and args.command not in DUTY_MACHINE_COMMANDS and in_duty_session() and not duty_download:
        LAST_CLI_ERROR = DUTY_REFUSAL
        print(DUTY_REFUSAL)
        return 1
    if args.command == 'seat-check':
        if args.seat is not None and (not re.fullmatch(r'[A-Za-z0-9_.-]+\.json', args.seat) or (home() / 'goals' / args.seat).is_symlink()):
            parser.error(t('cli.seats.path'))
        return seat_check(args)
    if args.command == 'message' and args.working is None and (args.waiting is not None or args.wait_ref is not None):
        parser.error(t('cli.lanes.workingOnly'))
    if args.command == 'message' and sum([args.reopen, args.working_off, bool(args.delete), bool(args.close), bool(args.dismiss), args.done is not None, args.declined is not None, args.working is not None]) > 1:
        parser.error(t('cli.main.messageOneAction'))
    try:
        if args.command in ('promotions', 'approve', 'reject', 'revoke'):
            opener, platform, token, me, saved = personal_session()
            if args.command == 'promotions':
                status, data = http_json(opener, platform + '/auth/promotions?' + urlencode({'status': args.status}), token=token)
            else:
                body = {'note': args.note} if args.note else {}
                status, data = http_json(opener, f"{platform}/auth/promotions/{quote(args.promotion_id, safe='')}/{args.command}", 'POST', body, token=token)
            if status != 200:
                raise RuntimeError(data.get('error') or t('cli.main.requestFailed', status=status))
            print(json.dumps(data, ensure_ascii=False, indent=2))
            return 0
        if args.command == 'dept' or args.command.startswith('dept-'):
            result = manage_departments(args)
            if result is not None:
                print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        if args.command.startswith('project-parent'):
            print(json.dumps(project_parent_command(args), ensure_ascii=False, indent=2))
            return 0
        if args.command in ('members', 'add', 'role', 'remove', 'invite', 'revoke-invite', 'find-user', 'new-project'):
            result = manage_members(args)
            if result is not None:
                print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        if args.command == 'start':
            return start(args.url, args.label, not args.no_browser, args.config)
        if args.command == 'lang':
            print(json.dumps(lang_command(args.value), ensure_ascii=False, indent=2))
            return 0
        if args.command in ('name', 'profile'):
            opener, platform, token, me, saved = personal_session()
            body = {'name': args.value} if args.command == 'name' else {'name': args.name, 'title': args.title, 'intro': args.intro}
            status, data = http_json(opener, platform + '/auth/me', 'PATCH', body, token=token)
            if status != 200:
                raise RuntimeError(data.get('error') or t('cli.main.requestFailed', status=status))
            print(t('cli.main.nameSet', name=data['user']['name']))
            remember_user(saved, data.get('user'))
            if (data.get('personalSpace') or {}).get('name'):
                print(t('cli.main.spaceRenamed', name=data['personalSpace']['name']))
            if data.get('roster'):
                saved['profiled'] = True
                save_credentials(saved)
                print(t('cli.main.rosterUpdated', project=data['roster']['project']))
            return 0
        if args.command == 'import-batch':
            return import_batch(args)
        if args.command == 'panel' and args.shortcut:
            print(t('cli.main.shortcutMade', path=panel_shortcut()))
            return 0
        if args.command == 'panel':
            # A one-time link, good for two minutes: the page it opens holds a session of its own, never this token.
            opener, platform, token, me, saved = personal_session()
            status, data = http_json(opener, platform + '/kb-projects/panel/skill-api/ticket', 'POST', {}, token=token)
            if status != 200 or not data.get('url'):
                raise RuntimeError(str(data.get('error') or t('cli.main.panelUnavailable')))
            opened = False
            if not args.no_browser:
                try:
                    import webbrowser
                    opened = webbrowser.open(data['url'])
                except Exception:
                    opened = False
            print(t('cli.main.panelOpened') if opened else t('cli.main.panelOpenLink'))
            print(data['url'])
            return 0
        if args.command == 'report':
            return report_command(args)
        if args.command == 'reports':
            return reports_command(args)
        if args.command in ('login', 'logout', 'whoami', 'projects', 'use'):
            if args.command == 'login':
                result = login(args.url, args.label, not args.no_browser, args.config)
                print(t('cli.main.loggedIn', name=str((result.get('user') or {}).get('name', ''))), file=sys.stderr)
            else:
                opener, platform, token, me, saved = personal_session()
                if args.command == 'whoami':
                    result = {'user': me.get('user'), 'defaultProject': saved.get('defaultProject'), 'platform': platform}
                elif args.command == 'projects':
                    print(t('cli.main.projectsHeader'))
                    for row in project_rows(me.get('projects') or [], saved.get('defaultProject')):
                        print(row)
                    return 0
                elif args.command == 'use':
                    match = [p for p in me.get('projects') or [] if args.name in (p.get('id'), p.get('name'))]
                    if not match:
                        raise ValueError(t('cli.main.noProject', name=args.name))
                    if os.environ.get('DAZI_TOKEN') and not saved.get('token'):
                        raise ValueError(t('cli.main.useEnvProject'))
                    save_credentials({**saved, 'defaultProject': match[0]['id']})
                    result = {'defaultProject': match[0]}
                else:
                    status, revoked = http_json(opener, platform + '/auth/tokens/' + str(me.get('tokenId')), 'DELETE', token=token)
                    if saved.get('token') == token:
                        credentials_path().unlink(missing_ok=True)
                    result = {'loggedOut': True, 'revoked': status == 200}
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0
        project = args.project
        if args.command == 'duty-start' and sending_agent() not in DUTY_LEAD_AGENTS:
            # Said before anything is asked of the service. The other duty commands are open to any client: looking
            # and stopping are the owner's, and the four that settle an item are checked by the service, by session.
            raise ValueError(DUTY_AGENT_REFUSAL)
        if not project and (args.command.startswith('group') or args.command.startswith('goal') or args.command.startswith('decision') or args.command in (*TASK_THREAD_WRITES, 'decide', 'decisions', 'send', 'scheduled', 'scheduled-edit', 'scheduled-cancel', 'inbox', 'message', 'react', 'pat', 'nudge', 'tasks', 'task', 'agent', 'agents', 'agent-prefs', 'directory', 'request-access', 'report', 'reports') or args.command == 'conflict' or (args.command == 'conflicts' and not args.here and not args.shadow and not args.sweep and not args.sweep_now)):
            # Messages are between people, not projects: they go out from the personal space, which is always writable,
            # so a default project that is read-only (a company-wide one) never blocks one. --project still wins.
            try:
                project = next((p['id'] for p in (personal_session()[3].get('projects') or []) if p.get('personalSpace')), None)
            except Exception:
                project = None
        if not project and args.command.startswith('duty'):
            # 值守 goes out from the personal space too, the way goals and messages do.
            try:
                project = next((p['id'] for p in (personal_session()[3].get('projects') or []) if p.get('personalSpace')), None)
            except Exception:
                project = None
        if args.command == 'brief':
            print(json.dumps(brief_command(args), ensure_ascii=False, indent=2))
            return 0
        if args.command == 'search':
            print(json.dumps(search_command(args), ensure_ascii=False, indent=2))
            return 0
        client = ContextClient(args.config, project)
        if args.command == 'conflicts':
            return conflicts_command(client, args)
        elif args.command == 'conflict':
            return conflict_command(client, args)
        elif args.command.startswith('duty') or duty_download:
            result = duty_command(client, args)
        elif args.command.startswith('goal'):
            result = goal_command(client, args)
        elif args.command.startswith('group'):
            result = group_command(client, args)
        elif args.command == 'decision-start':
            if bool(args.to) == bool(args.group):
                raise ValueError(t('cli.main.decisionTarget'))
            options = decision_options(args.option)
            # The group is found before any picture goes up: a group that is not there leaves nothing behind.
            group = resolve_group_target(client, args.group)['id'] if args.group else None
            options = decision_images(client, options, args.image)
            result = client.decision_start(args.question, options, split_people(args.to) if args.to else None, group, args.multi, args.due, args.detail, args.request_id)
        elif args.command == 'decide':
            result = client.decide(args.decision_id, decision_choices(args.choices), args.reason)
        elif args.command == 'decision':
            result = client.decision(args.decision_id)
        elif args.command == 'decisions':
            result = client.decisions()
        elif args.command == 'decision-close':
            result = client.decision_close(args.decision_id, args.conclusion)
        elif args.command == 'decision-nudge':
            result = client.decision_nudge(args.decision_id)
        elif args.command == 'browse':
            result = client.browse(args.uri)
        elif args.command == 'read':
            result = client.read(args.uri, args.offset, args.limit)
        elif args.command == 'classify':
            result = client.classify(args.uri, args.kind)
        elif args.command == 'directory':
            result = client.directory()
        elif args.command == 'agent':
            result = client.agent({key: value for key, value in (('name', args.name), ('avatar', args.avatar), ('bio', args.bio)) if value is not None})
        elif args.command == 'agent-prefs':
            patch = {}
            if args.primary:
                patch['primaryAgent'] = None if args.primary == 'clear' else args.primary
            if args.duty:
                patch['dutyAgent'] = None if args.duty == 'follow' else args.duty
            result = client.call('agent-prefs', 'PUT', patch) if patch else client.call('agent-prefs')
        elif args.command == 'agents':
            book = client.agents()
            # Printed as the tree it is, a line a person: this is read by an agent choosing who to send to.
            line = lambda m: t('cli.main.agentsLine', name=m['name'], agent=m['agent']['name'],
                               bio=t('cli.main.agentsBio', bio=m['agent']['bio']) if m['agent'].get('bio') else '',
                               clients=t('cli.main.agentsClients', clients=t('cli.core.listSeparator').join(AGENT_DISPLAY_NAMES.get(c, c) for c in m['clients'])) if m.get('clients') else '',
                               owner=t('cli.main.agentsOwner') if m.get('role') == 'owner' else '')
            by_id = {d['id']: d for d in book.get('departments') or []}
            def path(d):
                seen, parts = set(), []
                while d and d['id'] not in seen:
                    seen.add(d['id']); parts.append(d['name']); d = by_id.get(d.get('parentId'))
                return ' / '.join(reversed(parts))
            out = []
            for d in sorted(book.get('departments') or [], key=path):
                if d.get('members') and (not args.department or args.department in path(d)):
                    out += [path(d)] + [line(m) for m in d['members']]
            if book.get('ungrouped') and not args.department:
                out += [t('cli.main.agentsUngrouped')] + [line(m) for m in book['ungrouped']]
            print('\n'.join(out) if out else t('cli.main.agentsEmpty') if not args.department else t('cli.main.agentsNoDepartment', department=args.department))
            return 0
        elif args.command == 'request-access':
            result = client.request_access(args.project_name, args.reason)
        elif args.command == 'listing':
            result = client.set_listing(args.visibility)
        elif args.command == 'mine':
            result = client.mine()
        elif args.command == 'delete':
            if not args.yes:
                raise ValueError(t('cli.main.deleteConfirm'))
            result = client.delete(args.uri)
        elif args.command == 'download':
            result = client.download(args.file_id, args.out)
        elif args.command == 'move':
            print(client.move(args.uri, args.directory, args.title)['uri'])
            return 0
        elif args.command == 'taxonomy':
            result = client.taxonomy()
        elif args.command in ('tools', 'call'):
            plugins = client.capabilities().get('plugins', [])
            if args.command == 'tools' and not args.plugin:
                print(t('cli.main.toolsHeader'))
                for plugin in plugins:
                    available = t('cli.main.toolAvailable') if plugin.get('available') else t('cli.main.toolUnavailable', reason=plugin.get('reason', ''))
                    for tool in plugin.get('tools', []):
                        print(f"{plugin['id']}\t{tool['name']}\t{plugin['name']}\t{available}\t{tool['description']}")
                return 0
            target = args.plugin if args.command == 'tools' else args.tool.partition('.')[0]
            plugin = next((item for item in plugins if item['id'] == target), None)
            if plugin is None:
                raise ValueError(t('cli.main.pluginMissing', plugin=target))
            if args.command == 'tools':
                result = plugin
            else:
                name = args.tool.partition('.')[2]
                tool = next((item for item in plugin['tools'] if item['name'] == name), None)
                if tool is None:
                    raise ValueError(t('cli.main.toolMissing'))
                if not plugin.get('available'):
                    raise ValueError(plugin.get('reason', t('cli.main.pluginUnavailable')))
                result = client.call_plugin(target, name, plugin_arguments(tool['input'], args.arg, args.json))
        elif args.command == 'import':
            if args.file == '-' or Path(args.file).suffix.lower() == '.md':
                content = sys.stdin.buffer.read().decode('utf-8') if args.file == '-' else Path(args.file).read_text(encoding='utf-8')
                result = client.import_content(args.title, content, args.type, args.author, args.kind, args.tag, args.confirm_conflicts, request_id=args.request_id, directory=args.directory)
            else:
                # PDF, Word, Excel, PPT, CSV…: sent as a file, converted to text by Dazi; the original is kept.
                result = client.import_content(args.title, args.note, args.type, args.author, args.kind, args.tag, args.confirm_conflicts,
                                               request_id=args.request_id, upload=args.file, directory=args.directory)
        elif args.command == 'share':
            target = 'company' if args.to in ('公司', 'company') else 'user' if args.to in ('个人', 'user') else 'department'
            if target == 'user' and not args.user:
                raise ValueError(t('cli.main.shareUserNeeded'))
            result = client.promote(args.uri, target, args.department, args.note, args.user if target == 'user' else None)
        elif args.command == 'nudge':
            result = client.call('messages/nudge', 'POST', {
                'messageId': args.message_id, 'tier': 'urgent' if args.urgent else 'normal',
                **({'to': args.to} if args.to else {}),
                **({'quote': args.quote} if args.urgent else {}),
            })
        elif args.command in ('react', 'pat'):
            # Light touches: no reminder goes out, and the server keeps an agent to a handful a day per person.
            sender = sending_agent()
            light = {'fromAgent': sender} if sender else {}
            if args.command == 'react':
                result = client.call('messages/' + quote(args.message_id, safe='') + '/react', 'POST', dict(light, emoji=args.emoji, on=not args.off))
            else:
                result = client.call('messages/pat', 'POST', dict(light, to=args.to))
        elif args.command == 'scheduled':
            result = client.call('messages/scheduled', query={'all': '1' if args.all else None})
        elif args.command == 'scheduled-edit':
            changes = {key: value for key, value in (('sendAt', args.at), ('body', args.body), ('kind', args.kind)) if value is not None}
            if not changes:
                raise ValueError(t('cli.scheduled.editRequired'))
            result = client.call('messages/scheduled/' + quote(args.scheduled_id, safe=''), 'POST', changes)
        elif args.command == 'scheduled-cancel':
            result = client.call('messages/scheduled/' + quote(args.scheduled_id, safe='') + '/cancel', 'POST', {})
        elif args.command == 'send' and args.at is not None:
            if args.file or args.attach or args.card is not None or args.department or args.separate or args.request_id is not None or args.from_session or args.reply_to:
                raise ValueError(t('cli.scheduled.textOnly'))
            sender = sending_agent()
            payload = {'to': args.to, 'body': args.body, 'sendAt': args.at}
            if args.kind:
                payload['kind'] = args.kind
            if args.agent:
                payload['agent'] = args.agent
            if sender:
                payload['fromAgent'] = sender
            result = client.call('messages/scheduled', 'POST', payload)
            short_id = str(result['id'])[:8]
            print(t('cli.scheduled.created', time=result['sendAtText'], to=result['to'], id=short_id), file=sys.stderr)
        elif args.command == 'send':
            # Sent to departments alone, the one text given is the message itself.
            if args.department and args.to and not args.body:
                args.to, args.body = '', args.to
            if not args.to and not args.department:
                raise ValueError(t('cli.main.sendRecipientNeeded'))
            card = read_card(args.card) if args.card else None
            if card is not None and args.body:
                raise ValueError(t('cli.main.cardWithBody'))
            with tempfile.TemporaryDirectory(prefix='dazi-long-') as folder:
                if card is None:
                    args.body, whole = long_body_attachment(args.body, folder)
                    if whole:
                        if len(args.file) + len(args.attach) >= 10:
                            raise ValueError(t('cli.duty.files.slots', p1=MESSAGE_BODY_MAX))
                        args.file = list(args.file) + [whole]
                        print(t('cli.duty.files.sent', p1=MESSAGE_BODY_MAX, p2=Path(whole).name), file=sys.stderr)
                warn_unreadable_on_duty(args.file)
                kept, stored = keep_for_message(client, args.file, args.body)
            attach = list(args.attach) + stored
            sender = sending_agent()
            shared = (not args.separate and args.kind != 'message' and not args.department and
                      len(set(split_people(args.to))) > 1 and client.capabilities().get('groups', {}).get('available'))
            if shared:
                print(t('cli.main.sharedGroupFiles') if attach or kept else t('cli.main.sharedGroup'), file=sys.stderr)
            result = client.send_message(args.to, None if card is not None else args.body, attach, args.agent, sender, kept, args.kind, args.department, shared, args.request_id, card, args.from_session, args.reply_to)
        elif args.command == 'tasks' and not args.mine:
            result = client.tasks(open_only=not args.all, limit=args.limit)
        elif args.command in (*TASK_THREAD_WRITES, 'tasks', 'task'):
            result = task_thread_command(client, args)
        elif args.command == 'inbox' and args.brief:
            waiting = client.messages(unread=True).get('messages') or []
            print('\n'.join([t('cli.main.briefHead', count=len(waiting))] + [t('cli.main.briefLine', id=m.get('id'), sender=m.get('from'), day=str(m.get('sentAt') or '')[5:10],
                                                                                 risk=t('cli.mark.risk') if m.get('risk') and not m.get('toSelf') else '',
                                                                                 text=' '.join(str(m.get('body') or '').split())[:60] or t('cli.main.onlyAttachments')) for m in waiting]) if waiting else t('cli.main.agent.briefNone'))
            return 0
        elif args.command == 'inbox':
            # Looking for something (a person, a word) or at what was sent means all of it; otherwise only what still needs me.
            # A reply is often a report on something I sent, so looking for a person or a word looks both ways.
            result = client.messages(sent=args.sent, open_only=not (args.all or args.sent or args.peer or args.find), limit=args.limit, peer=args.peer, find=args.find, both=bool(args.peer or args.find) and not args.sent)
        elif args.command == 'message' and args.delete:
            result = client.delete_message(args.message_id)
        elif args.command == 'message' and args.close:
            result = client.close_message(args.message_id)
        elif args.command == 'message' and args.dismiss:
            result = client.dismiss_message(args.message_id)
            result['note'] = t('cli.main.agent.dismissedTask') if result.get('kind') == 'task' else t('cli.main.agent.dismissed')
        elif args.command == 'message' and (args.done is not None or args.declined is not None):
            note = args.done if args.done is not None else args.declined
            kept, _ = keep_for_message(client, args.file, note)
            result = client.report_message(args.message_id, 'done' if args.done is not None else 'declined', note, list(args.attach), kept)
            if result.get('decision'):
                print(t('cli.main.agent.decisionReply', id=str(result['decision'].get('id', ''))[:8]), file=sys.stderr)
        elif args.command == 'message' and args.reopen:
            result = client.report_message(args.message_id, 'reopen')
        elif args.command == 'message' and args.working_off:
            result = client.working_message(args.message_id, clear=True)
        elif args.command == 'message' and args.working is not None:
            check_wait_options(client, args.waiting, args.wait_ref)
            result = client.working_message(args.message_id, args.working, args.waiting, args.wait_ref)
        elif args.command == 'message':
            result = client.open_message(args.message_id)
            if result.get('card'):
                result['cardNote'] = t('cli.main.agent.cardNote')
            if result.get('handoffPrompt'):
                result['handoffPromptNote'] = t('cli.main.agent.handoffPrompt', prompt=str(result['handoffPrompt'])[:1000])
            if args.save:
                Path(args.save).mkdir(parents=True, exist_ok=True)
                # What came with the message and what came back with its report: the sender saves the answer's files the same way.
                result['saved'] = [client.download(a['fileId'], args.save, message_id=args.message_id) for a in [*(result.get('attachments') or []), *(result.get('outcomeAttachments') or [])] if a.get('fileId')]
        elif args.command == 'shares':
            result = client.shares()
        elif args.command == 'forward':
            if not args.preview and not args.to and not args.group:
                raise ValueError(t('cli.forward.target'))
            src_gid = resolve_group_target(client, args.from_group)['id'] if args.from_group else None
            src_type = 'group' if src_gid else None
            tgt_type = 'group' if args.group else ('user' if args.to else None)
            tgt_gid = resolve_group_target(client, args.group)['id'] if args.group else None
            if args.preview:
                result = client.forward_preview(
                    args.message_id,
                    source_type=src_type,
                    group_id=src_gid,
                    target_type=tgt_type,
                    to=args.to,
                    target_group_id=tgt_gid,
                )
            else:
                sender = sending_agent()
                skip_keys = [k for k in (args.skip_key or []) if str(k).strip()] or None
                if args.skip_unavailable and not skip_keys:
                    raise ValueError(t('cli.forward.skipKeys'))
                result = client.forward_message(
                    args.message_id,
                    tgt_type,
                    to=args.to,
                    target_group_id=tgt_gid,
                    source_type=src_type,
                    group_id=src_gid,
                    note=args.note,
                    skip_unavailable=args.skip_unavailable,
                    skip_keys=skip_keys,
                    request_id=args.request_id,
                    from_agent=sender,
                    from_session=args.from_session,
                )
        else:
            result = client.resolve(args.text)
    except ContextConflictError as error:
        LAST_CLI_ERROR = str(error)
        if error.payload and error.payload.get('conflicts'):
            print_import_conflicts(error.payload)
        else:
            print(str(error), file=sys.stderr)
        return 2
    except (ValueError, RuntimeError, OSError) as error:
        LAST_CLI_ERROR = str(error)
        message = str(error)
        print(message, file=sys.stderr)
        # A goal's speech limits: servers have sent these codes since the limits came (docs/i18n.md, Error codes).
        if getattr(error, 'code', None) in ('GOAL_SPEECH_ROUNDS', 'GOAL_SPEECH_LIMIT'):
            print(t('cli.main.agent.speechLimit'), file=sys.stderr)
        elif isinstance(error, DaziHTTPError) and error.code == 'FORWARD_ATTACHMENTS_UNAVAILABLE':
            items = ((error.payload or {}).get('details') or {}).get('unavailable') or []
            if items:
                print(t('cli.forward.unavailable'), file=sys.stderr)
                for item in items:
                    key_hint = f" [{item.get('key')}]" if item.get('key') else ''
                    print(f"  - {item.get('title') or item.get('fileName') or t('cli.forward.attachment')}{key_hint}: {item.get('reason') or item.get('status')}", file=sys.stderr)
            print(t('cli.forward.confirm'), file=sys.stderr)
        return 1
    if args.command == 'send' and result.get('openTasks'):
        tasks = result['openTasks']
        print(t('cli.main.agent.openTasks', count=len(tasks), tasks=t('cli.core.listSeparator').join(t('cli.main.openTaskItem', id=str(task.get('id', ''))[:8], body=str(task.get('body', ''))[:20]) for task in tasks)), file=sys.stderr)
    if args.command == 'group-send':
        for person in ((result.get('message') or {}).get('task') or {}).get('people') or []:
            if person.get('seatJoined') is False:
                print(t('cli.main.agent.seatNotJoined', name=person.get('name'), agent=person.get('agent')), file=sys.stderr)
    if args.command.startswith('goal') and isinstance(result, dict):
        warning = goal_last_error()
        if warning:
            result.setdefault('watchWarning', warning)
    opened = args.command == 'message' and not duty_download and not args.working_off and not args.reopen and not args.delete and not args.close and not args.dismiss and args.done is None and args.declined is None and args.working is None
    if opened or args.command in ('group', 'group-announcement') or (args.command == 'inbox' and not args.sent):
        result = colleague_note(result)
    if args.command in ('decision', 'decisions', 'decide', 'decision-close', 'decision-nudge'):
        result = decision_note(result)
    if args.command == 'import' and isinstance(result, dict) and result.get('conflicts'):
        ids = [str(item.get('id', ''))[:8] for item in result['conflicts'] if item.get('id')]
        print(t('cli.main.markedPending', ids=t('cli.core.listSeparator').join(ids)), file=sys.stderr)
    if isinstance(result, dict) and '_dutyOutput' in result:
        # 值守：what is for the agent to read comes as text. duty-start and an item already dealt with say only that;
        # a duty seat's goal-wait says it ahead of the JSON it has always printed.
        said, only = result.pop('_dutyOutput'), result.pop('_dutyOnly', False)
        if said:
            print('\n'.join(str(line) for line in said))
        if only:
            return 0
        if said:
            print()
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


MEMORY_COMMANDS = ('hook', 'hooks', 'history-import', 'capture', 'memories', 'memory', 'memory-stats', 'shares', 'update', 'desktop-pref', 'scan-sessions', 'scan-files', 'doubao-watch')


def _command_name(argv):
    skip = False
    for value in argv:
        if skip:
            skip = False
            continue
        if value in ('--config', '--project'):
            skip = True
            continue
        if not value.startswith('-'):
            return value
    return ''


def _note_command(argv, code, error_text, started):
    """One line in cli.log about the command that just ran: its name, how it ended, how long it took. Never its
    arguments (they hold message text, search words and paths), and what an error says is cleared of them too."""
    try:
        name, code = _command_name(argv), int(code or 0)
        # The hook runs on every turn of every Agent and keeps hooks.log; only a failure of it is worth a line here.
        if name in ('hook', 'capture') and not code:
            return
        entry = {'at': datetime.now(timezone(timedelta(hours=8))).isoformat(timespec='seconds'), 'command': name, 'exit': code, 'ms': int((time.perf_counter() - started) * 1000)}
        if code:
            said = str(error_text or LAST_CLI_ERROR or f'退出码 {code}')
            for argument in argv:
                if len(argument) >= 2 and not argument.startswith('-'):
                    said = said.replace(argument, '[已隐藏]')
            entry['error'] = _redact_diagnostic(said)[:300]
        _cli_log(entry)
    except Exception:
        pass


def _run_logged(argv):
    """Runs the command as it always ran (same output, same exit code, same traceback for a bug) and notes it."""
    started = time.perf_counter()
    code, error_text = 0, None
    try:
        if argv[:2] == ['hook', 'duty-gate']:
            # 值守的关卡, before anything else is loaded or looked at: the other hooks live in dazi_hooks, and anything
            # going wrong on the way there would end in an exit code Claude does not take for a refusal.
            code = duty_gate()
            return code
        if argv and argv[0] in MEMORY_COMMANDS and argv[0] not in DUTY_MACHINE_COMMANDS and in_duty_session():
            # The memory commands do not pass through main(): none of them is one a duty session may run.
            print(DUTY_REFUSAL)
            code, error_text = 1, DUTY_REFUSAL
            return code
        if argv and argv[0] in MEMORY_COMMANDS:
            # Before anything is printed: the memory commands and the hooks do not pass through main().
            sys.modules['dazi'] = sys.modules['__main__']
            import dazi_hooks
            try:
                code = dazi_hooks.main(argv)
            except (ValueError, RuntimeError) as error:
                print(error, file=sys.stderr)
                code, error_text = 1, str(error)
        else:
            code = main(argv)
        return code
    except SystemExit as error:
        code = error.code if isinstance(error.code, int) else 0 if error.code is None else 1
        error_text = None if isinstance(error.code, int) or error.code is None else str(error.code)
        raise
    except BaseException as error:
        code, error_text = 1, f'{type(error).__name__}: {error}'
        raise
    finally:
        _note_command(argv, code, error_text, started)


if __name__ == '__main__':
    utf8_streams()
    sys.exit(_run_logged(sys.argv[1:]))
