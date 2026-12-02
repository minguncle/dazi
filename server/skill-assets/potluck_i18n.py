#!/usr/bin/env python3
"""Chinese and English for the Skill (docs/i18n.md): the command line (potluck.py), its hooks (potluck_hooks.py), the
MCP server (potluck_mcp.py) and the project client (project_client.py). Standard library only.

The words are in locales/zh-CN.json and locales/en.json next to this file: flat JSON objects with the same keys
(`cli.*`, `hooks.*`, `mcp.*`, `client.*`), `{name}` placeholders, and for a count `key.one` and `key.other`. A key
with `.agent.` in it is an instruction for the agent rather than words for a person: the two languages say the same
permissions, the same order and the same commands, word for word where it is a command.

Which language, the first that says one:
  1. POTLUCK_LANG: zh-CN or en (any zh or en tag); auto, empty or anything else says none;
  2. the person's setting: `potluck.py lang auto|zh-CN|en`, kept in ~/.potluck/settings.json, and kept in step with
     the account's own (what /auth/me and the approved device login say, `follow_account`);
  3. the system's: LC_ALL, LC_MESSAGES, LANG, then the display language of Windows or macOS;
  4. English.
A run keeps the language it started with, except where it learns the account's (`follow_account`) or the person
changes it (`potluck.py lang`).
"""
import json
import os
from pathlib import Path
import re
import sys

LOCALES = ('zh-CN', 'en')
DEFAULT_LOCALE = 'en'
# What a person can choose: follow the system, or one of the languages.
SETTINGS = ('auto', 'zh-CN', 'en')
# The header that says which language a caller shows (sent only when POTLUCK_LANG decided).
LANG_HEADER = 'X-Potluck-Lang'
LOCALES_DIR = Path(__file__).resolve().parent / 'locales'
PLACEHOLDER = re.compile(r'\{([A-Za-z_][A-Za-z0-9_]*)\}')


def normalize(value):
    """'zh-CN' for any zh tag (zh, zh_CN.UTF-8, zh-Hans, zh-TW), 'en' for any en tag, None for anything else."""
    tag = str(value or '').strip().split('.', 1)[0].split('@', 1)[0].replace('_', '-').lower()
    if tag == 'zh' or tag.startswith('zh-'):
        return 'zh-CN'
    if tag == 'en' or tag.startswith('en-'):
        return 'en'
    return None


# ---- the person's setting on this machine ----

def settings_path():
    return Path(os.environ.get('POTLUCK_HOME') or (Path.home() / '.potluck')) / 'settings.json'


def _read_settings():
    try:
        value = json.loads(settings_path().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def setting():
    """The person's own setting here: 'auto', 'zh-CN' or 'en'."""
    value = _read_settings().get('lang')
    return value if value in SETTINGS else 'auto'


def save_setting(value):
    """Keeps `value` ('auto', 'zh-CN' or 'en') as the setting on this machine. Answers whether anything changed."""
    if value not in SETTINGS:
        raise ValueError(t('cli.lang.invalid', value=value))
    saved = _read_settings()
    if (saved.get('lang') if saved.get('lang') in SETTINGS else 'auto') == value:
        return False
    saved['lang'] = value
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.tmp')
    temp.write_text(json.dumps(saved, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    os.replace(temp, path)
    return True


# ---- the language of this run ----

def env_locale():
    """The language POTLUCK_LANG names, or None."""
    return normalize(os.environ.get('POTLUCK_LANG'))


def _windows_locale():
    try:
        import ctypes
        language = ctypes.windll.kernel32.GetUserDefaultUILanguage() & 0x3FF
    except Exception:
        return None
    return {0x04: 'zh-CN', 0x09: 'en'}.get(language)


def _mac_locale():
    try:
        import plistlib
        with open(Path.home() / 'Library' / 'Preferences' / '.GlobalPreferences.plist', 'rb') as handle:
            preferences = plistlib.load(handle)
    except Exception:
        return None
    for tag in list(preferences.get('AppleLanguages') or []) + [preferences.get('AppleLocale')]:
        found = normalize(tag)
        if found:
            return found
    return None


def system_locale():
    """The system's language: the first of LC_ALL, LC_MESSAGES and LANG that is set (as the server's cliLocale reads
    them), else the display language of Windows or macOS; None when it is neither Chinese nor English."""
    for name in ('LC_ALL', 'LC_MESSAGES', 'LANG'):
        if os.environ.get(name):
            found = normalize(os.environ[name])
            if found:
                return found
            break
    if os.name == 'nt':
        return _windows_locale()
    if sys.platform == 'darwin':
        return _mac_locale()
    return None


def resolve():
    """(locale, source): source is 'env' (POTLUCK_LANG), 'setting', 'system' or 'default'."""
    found = env_locale()
    if found:
        return found, 'env'
    found = normalize(setting())
    if found:
        return found, 'setting'
    found = system_locale()
    if found:
        return found, 'system'
    return DEFAULT_LOCALE, 'default'


_current = []


def locale():
    """The language of this run."""
    if not _current:
        _current.append(resolve()[0])
    return _current[0]


def use(value):
    """Speaks `value` (any zh or en tag) for the rest of this run; anything else changes nothing. Answers the language."""
    found = normalize(value)
    if found:
        _current[:] = [found]
    return locale()


def follow_account(value, keep=True):
    """The account's own setting, as /auth/me or the approved device login says it ('auto', 'zh-CN' or 'en'): kept as
    this machine's setting (`keep`: not when POTLUCK_TOKEN may be someone else's) and spoken for the rest of this run,
    unless POTLUCK_LANG says otherwise. Anything else (an older server says nothing) changes nothing."""
    if value not in SETTINGS:
        return locale()
    if keep:
        try:
            save_setting(value)
        except (OSError, ValueError):
            pass
    if not env_locale():
        _current[:] = [normalize(value) or resolve()[0]]
    return locale()


def request_headers(headers):
    """What a request to Potluck says about the language (docs/i18n.md): X-Potluck-Lang when POTLUCK_LANG decided, so
    the server answers in it whatever the person's setting; otherwise Accept-Language with this run's language, which
    the server takes after the person's own setting, the same order as here."""
    forced = env_locale()
    if forced:
        headers[LANG_HEADER] = forced
    else:
        headers.setdefault('Accept-Language', locale())
    return headers


# ---- the words ----

_messages = {}


def _flatten(value, path='', out=None):
    out = {} if out is None else out
    for key, inner in value.items():
        name = f'{path}.{key}' if path else key
        if isinstance(inner, dict):
            _flatten(inner, name, out)
        elif isinstance(inner, str):
            out[name] = inner
    return out


def messages(lang):
    """Every string of `lang` ('zh-CN' or 'en'), read once."""
    if lang not in _messages:
        try:
            data = json.loads((LOCALES_DIR / f'{lang}.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            data = {}
        _messages[lang] = _flatten(data) if isinstance(data, dict) else {}
    return _messages[lang]


def _plural(lang, count):
    return 'one' if lang == 'en' and count == 1 else 'other'


def _counted(params):
    count = params.get('count')
    return isinstance(count, (int, float)) and not isinstance(count, bool)


def translate(lang, key, params=None):
    """The words of `key` in `lang`, placeholders filled from `params`. A number `count` picks `key.one` or
    `key.other`. A key Chinese lacks is said in English; a key nobody has comes back as the key itself; a placeholder
    without a value stays as written. Only `{name}` is a placeholder: other braces (JSON in an example) stay."""
    params = params or {}
    lang = normalize(lang) or DEFAULT_LOCALE

    def find(dictionary):
        if _counted(params) and f'{key}.other' in dictionary:
            return dictionary.get(f"{key}.{_plural(lang, params['count'])}", dictionary[f'{key}.other'])
        if key in dictionary:
            return dictionary[key]
        return dictionary.get(f'{key}.other')
    text = find(messages(lang))
    if not isinstance(text, str) and lang != DEFAULT_LOCALE:
        text = find(messages(DEFAULT_LOCALE))
    if not isinstance(text, str):
        return key
    return PLACEHOLDER.sub(lambda m: str(params[m.group(1)]) if params.get(m.group(1)) is not None else m.group(0), text)


def t(key, **params):
    """The words of `key` in this run's language."""
    return translate(locale(), key, params)


def tl(lang, key, **params):
    """The words of `key` in `lang`."""
    return translate(lang, key, params)


def has(key):
    return key in messages(DEFAULT_LOCALE) or f'{key}.other' in messages(DEFAULT_LOCALE)


def variants(key, **params):
    """The words of `key` in every language, for recognising something said in either (a mark the hooks look for in a
    transcript written before the language changed). The current language's first."""
    out = []
    for lang in (locale(),) + tuple(lang for lang in LOCALES if lang != locale()):
        text = translate(lang, key, params)
        if text not in out:
            out.append(text)
    return tuple(out)


def language_name(lang):
    return t('cli.lang.name.' + (normalize(lang) or DEFAULT_LOCALE))
