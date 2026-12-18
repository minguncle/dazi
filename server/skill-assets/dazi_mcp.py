#!/usr/bin/env python3
"""搭子项目上下文 MCP 服务（stdio，JSON-RPC 2.0，只用标准库）。工具与 dazi.py 命令一一对应。

在 Claude Code / Codex 里登记：
  {"mcpServers": {"dazi-context": {"command": "python3", "args": ["<Skill 目录>/scripts/dazi_mcp.py"]}}}
"""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dazi import ContextClient, ContextConflictError, decision_images, resolve_group_target  # noqa: E402
from dazi_i18n import t  # noqa: E402

PROTOCOL = '2024-11-05'
TOOLS = [
    {'name': 'context_search', 'description': t('mcp.agent.contextSearch.description'),
     'inputSchema': {'type': 'object', 'properties': {
         'query': {'type': 'string'}, 'tags': {'type': 'array', 'items': {'type': 'string'}, 'description': t('mcp.agent.contextSearch.tags')},
         'limit': {'type': 'integer', 'minimum': 1, 'maximum': 50, 'default': 10}, 'company': {'type': 'boolean', 'default': True}},
         'required': ['query']}},
    {'name': 'context_browse', 'description': t('mcp.agent.contextBrowse.description'),
     'inputSchema': {'type': 'object', 'properties': {'uri': {'type': 'string'}}}},
    {'name': 'context_read', 'description': t('mcp.agent.contextRead.description'),
     'inputSchema': {'type': 'object', 'properties': {'uri': {'type': 'string'}, 'offset': {'type': 'integer', 'default': 0}, 'limit': {'type': 'integer', 'default': -1}}, 'required': ['uri']}},
    {'name': 'context_taxonomy', 'description': t('mcp.agent.contextTaxonomy.description'), 'inputSchema': {'type': 'object', 'properties': {}}},
    {'name': 'context_resolve', 'description': t('mcp.agent.contextResolve.description'),
     'inputSchema': {'type': 'object', 'properties': {'text': {'type': 'string'}}, 'required': ['text']}},
    {'name': 'context_import', 'description': t('mcp.agent.contextImport.description'),
     'inputSchema': {'type': 'object', 'properties': {
         'title': {'type': 'string'}, 'content': {'type': 'string'}, 'type': {'type': 'string'},
         'kind': {'type': 'string', 'description': t('mcp.agent.contextImport.kind')}, 'tags': {'type': 'array', 'items': {'type': 'string'}, 'description': t('mcp.agent.contextImport.tags')},
         'author': {'type': 'string'}, 'confirmConflicts': {'type': 'boolean', 'default': False}},
         'required': ['title', 'content', 'type', 'author'], 'additionalProperties': False}},
]

# Listed only when the server says decisions are open to this person (capabilities.decisions.available): production
# starts with them off, and six tools that only ever answer "not open yet" would send the agent the wrong way. Someone
# who may answer decisions but not start them (while a few people try them out) gets all but decision_start.
# An older server says nothing about decisions, and a start that could not read the capabilities cannot tell; both list none.
DECISION_TOOLS = [
    {'name': 'decision_start', 'description': t('mcp.agent.decisionStart.description'),
     'inputSchema': {'type': 'object', 'properties': {
         'question': {'type': 'string', 'description': t('mcp.agent.decisionStart.question')},
         'options': {'type': 'array', 'minItems': 2, 'maxItems': 10, 'items': {'anyOf': [{'type': 'string'}, {'type': 'object', 'properties': {'label': {'type': 'string'}, 'note': {'type': 'string'}, 'image': {'type': 'string', 'description': t('mcp.agent.decisionStart.image')}}, 'required': ['label']}]}, 'description': t('mcp.agent.decisionStart.options')},
         'to': {'type': 'array', 'items': {'type': 'string'}, 'description': t('mcp.agent.decisionStart.to')},
         'group': {'type': 'string', 'description': t('mcp.agent.decisionStart.group')},
         'multi': {'type': 'boolean', 'default': False, 'description': t('mcp.agent.decisionStart.multi')},
         'due': {'type': 'string', 'description': t('mcp.agent.decisionStart.due')},
         'detail': {'type': 'string', 'description': t('mcp.agent.decisionStart.detail')}},
         'required': ['question', 'options'], 'additionalProperties': False}},
    {'name': 'decide', 'description': t('mcp.agent.decide.description'),
     'inputSchema': {'type': 'object', 'properties': {'id': {'type': 'string', 'description': t('mcp.agent.decide.id')}, 'choices': {'type': 'array', 'items': {'type': 'integer', 'minimum': 1}, 'description': t('mcp.agent.decide.choices')}, 'reason': {'type': 'string', 'description': t('mcp.agent.decide.reason')}}, 'required': ['id', 'choices'], 'additionalProperties': False}},
    {'name': 'decision_get', 'description': t('mcp.agent.decisionGet.description'),
     'inputSchema': {'type': 'object', 'properties': {'id': {'type': 'string'}}, 'required': ['id']}},
    {'name': 'decisions_list', 'description': t('mcp.agent.decisionsList.description'), 'inputSchema': {'type': 'object', 'properties': {}}},
    {'name': 'decision_close', 'description': t('mcp.agent.decisionClose.description'),
     'inputSchema': {'type': 'object', 'properties': {'id': {'type': 'string'}, 'conclusion': {'type': 'string'}}, 'required': ['id']}},
    {'name': 'decision_nudge', 'description': t('mcp.agent.decisionNudge.description'), 'inputSchema': {'type': 'object', 'properties': {'id': {'type': 'string'}}, 'required': ['id']}},
]


# Shown in place of the plugin tools when they could not be read at start, so the agent is told why and what to do
# instead of finding nothing and taking it for "no such data".
PLUGINS_TOOL = 'context_plugins'
PLUGINS_FIX = t('mcp.agent.pluginsFix')


def plugins_notice(reason):
    return {'name': PLUGINS_TOOL, 'inputSchema': {'type': 'object', 'properties': {}},
            'description': t('mcp.agent.pluginsNotice', reason=reason)}


def discover_tools(client):
    """The decision tools if they are open, the plugin tools of the project this server is bound to, how to reach each,
    and why there are none if reading them failed."""
    try:
        capabilities = client().capabilities()
        plugins = capabilities['plugins']
        decisions = capabilities.get('decisions')
        discovered, routes = [], {}
        if isinstance(decisions, dict) and decisions.get('available') is True:
            discovered += [tool for tool in DECISION_TOOLS if tool['name'] != 'decision_start' or decisions.get('start') is not False]
        for plugin in plugins:
            for tool in plugin['tools']:
                name = plugin['id'].replace('-', '_') + '__' + tool['name']
                description = tool['description']
                if not plugin.get('available'):
                    description += t('mcp.agent.unavailable', reason=plugin.get('reason', ''))
                discovered.append({'name': name, 'description': description, 'inputSchema': tool['input']})
                routes[name] = (plugin['id'], tool['name'])
        return discovered, routes, None
    except (ValueError, RuntimeError, OSError, KeyError, TypeError) as error:
        reason = str(error).strip() or type(error).__name__
        print(t('mcp.notice.pluginsNotLoaded', reason=reason), file=sys.stderr)
        return [plugins_notice(reason)], {}, reason


def call_tool(client, name, args, routes=None):
    if name == PLUGINS_TOOL:
        return {'loaded': False, 'fix': PLUGINS_FIX}
    if name in (routes or {}):
        plugin, tool = routes[name]
        return client.call_plugin(plugin, tool, args)
    if name == 'context_search':
        return client.search(args['query'], args.get('tags') or [], int(args.get('limit', 10)), bool(args.get('company', True)))
    if name == 'context_browse':
        return client.browse(args.get('uri'))
    if name == 'context_read':
        return client.read(args['uri'], int(args.get('offset', 0)), int(args.get('limit', -1)))
    if name == 'context_taxonomy':
        return client.taxonomy()
    if name == 'context_resolve':
        return client.resolve(args['text'])
    if name == 'context_import':
        return client.import_content(args['title'], args['content'], args['type'], args['author'], args.get('kind'), args.get('tags'), args.get('confirmConflicts', False))
    if name == 'decision_start':
        # A group by its name or the first eight of its number, as the command line takes it.
        group = resolve_group_target(client, args['group'])['id'] if args.get('group') else None
        options = []
        for option in args['options']:
            if isinstance(option, str):
                options.append(option)
            elif isinstance(option, dict):
                item = {key: value for key, value in option.items() if key in ('label', 'note')}
                options.append(item)
            else:
                raise ValueError(t('mcp.error.optionInvalid'))
        image_specs = []
        for index, option in enumerate(args['options'], 1):
            if isinstance(option, dict) and option.get('image'):
                image_specs.append(f'{index}={option["image"]}')
        return client.decision_start(args['question'], decision_images(client, options, image_specs), args.get('to'), group, args.get('multi', False), args.get('due'), args.get('detail'))
    if name == 'decide':
        return client.decide(args['id'], args['choices'], args.get('reason'))
    if name == 'decision_get':
        return client.decision(args['id'])
    if name == 'decisions_list':
        return client.decisions()
    if name == 'decision_close':
        return client.decision_close(args['id'], args.get('conclusion'))
    if name == 'decision_nudge':
        return client.decision_nudge(args['id'])
    raise ValueError(t('mcp.error.unknownTool', name=name))


def handle(message, client, discovered=(), routes=None):
    method, rid = message.get('method'), message.get('id')
    if method == 'initialize':
        return {'protocolVersion': PROTOCOL, 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'dazi-context', 'version': '1.0.0'}}
    if method == 'tools/list':
        return {'tools': TOOLS + list(discovered)}
    if method == 'tools/call':
        params = message.get('params') or {}
        try:
            # The notice needs no project; asking for a client here would only fail again for the reason it reports.
            result = call_tool(None if params.get('name') == PLUGINS_TOOL else client(), params.get('name'), params.get('arguments') or {}, routes)
            return {'content': [{'type': 'text', 'text': json.dumps(result, ensure_ascii=False)}]}
        except ContextConflictError as error:
            # Only the new kind of conflict carries the points to show the user; the older one keeps its plain text.
            if (error.payload or {}).get('conflicts'):
                return {'content': [{'type': 'text', 'text': json.dumps(error.payload, ensure_ascii=False)}], 'isError': True}
            return {'content': [{'type': 'text', 'text': str(error)}], 'isError': True}
        except (ValueError, RuntimeError, KeyError) as error:
            return {'content': [{'type': 'text', 'text': str(error)}], 'isError': True}
    if method == 'ping':
        return {}
    if rid is None:
        return None  # notifications such as notifications/initialized
    raise LookupError(method)


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8')
    cached = []
    client = lambda: cached[0] if cached else cached.append(ContextClient()) or cached[0]
    discovered, routes, _ = discover_tools(client)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        try:
            result = handle(message, client, discovered, routes)
            if result is None or message.get('id') is None:
                continue
            reply = {'jsonrpc': '2.0', 'id': message['id'], 'result': result}
        except LookupError as error:
            reply = {'jsonrpc': '2.0', 'id': message.get('id'), 'error': {'code': -32601, 'message': f'Method not found: {error}'}}
        sys.stdout.write(json.dumps(reply, ensure_ascii=False) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
