// @vitest-environment node
// 目标模式在本机的那一半：一轮结束时的钩子、goal-* 命令、等待和叫醒。都不联网：访问服务端的那一层换成假的。
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

// 这个文件里每条用例都要起 Python 子进程，机器忙时光启动就要几秒，默认的 5 秒限时会误报。
vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const python = process.platform === 'win32' ? 'python' : 'python3'
let dir

// dazi_hooks imports `dazi` as a module, the same way dazi.py loads it at run time. The session is the one named
// here, whatever agent the tests themselves are run from.
function run(code, env = {}) {
  const script = join(dir, 'probe.py')
  writeFileSync(script, `import sys, json\nsys.path.insert(0, ${JSON.stringify(assets)})\nimport dazi_hooks as h\ndef isolated_watch(event, args):\n    if event == 'subprocess.Popen' and isinstance(args[1], (list, tuple)) and 'goal-watch' in args[1]:\n        raise OSError('测试禁止启动真实看门程序')\nsys.addaudithook(isolated_watch)\n${code}\n`)
  return execFileSync(python, ['-B', script], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8', DAZI_HOME: dir, CODEX_HOME: join(dir, "codex-home"), DAZI_TOKEN: '', CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '', DSH_SESSION_ID: '', CLAUDECODE: '1', CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONVERSATION_ID: '', DAZI_SESSION_ID: 'c1', DAZI_CODEX_BIN: '', ANTIGRAVITY_CONFIG_DIR: join(dir, 'no-antigravity'), CLAUDE_DESKTOP_CONFIG: join(dir, 'no-desktop', 'claude_desktop_config.json'), ...env } }).replace(/\r\n/g, '\n')
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'zy-goals-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('目标模式的钩子', () => {
  it('普通会话不创建访问层并返回空对象', () => {
    const output = run("class Fake:\n    created=0\n    def __init__(self): Fake.created += 1; raise AssertionError('must not create')\nh.dazi.ContextClient=Fake\nh.hook_input = lambda: {'session_id': 'ordinary'}\nh.hook_capture('claude')")
    expect(output.trim()).toBe('{}')
  })

  it('Claude 没有等待进程时阻止结束，续钩和活进程放行', () => {
    const blocked = JSON.parse(run("p=h.goal_seat_file('claude', 'c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','waitPid':0}))\nh.hook_input = lambda: {'session_id':'c1'}\nh.hook_capture('claude')"))
    expect(blocked).toMatchObject({ decision: 'block' })
    expect(blocked.reason).toContain('goal-wait g1')
    const continued = run("p=h.goal_seat_file('claude', 'c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','waitPid':0}))\nh.hook_input = lambda: {'session_id':'c1','stop_hook_active':True}\nh.hook_capture('claude')")
    expect(continued.trim()).toBe('{}')
    const alive = run("p=h.goal_seat_file('claude', 'c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','waitPid':__import__('os').getpid()}))\nh.hook_input = lambda: {'session_id':'c1'}\nh.hook_capture('claude')")
    expect(alive.trim()).toBe('{}')
  })

  it('Codex 等待程序不存在时按会话编号拉起并放行', () => {
    const output = run("p=h.goal_seat_file('codex', 'x1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'x1','pid':0}))\nseen=[]\nh.dazi.launch_goal_watch = lambda group, session, binary=None: seen.append((group,session,binary))\nh.hook_input = lambda: {'session_id':'x1'}\nh.hook_capture('codex')\nprint(json.dumps(seen))")
    expect(JSON.parse(output.trim().split('\n').at(-1))).toEqual([['g1', 'x1', null]])
    expect(output.trim().split('\n')[0]).toBe('{}')
  })

  it('Antigravity 续钩仍然等待，只推进 notified 不推进 cursor', () => {
    const output = run("p=h.goal_seat_file('antigravity', 'a1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'a1','cursor':2,'notified':2}))\nclass Fake:\n    responses=[{'events':[],'cursor':5,'goal':{'state':'running'}},{'events':[{'text':'不应出现在 reason'}],'cursor':7,'goal':{'state':'running'}}]\n    def goal(self,*args,**kwargs): return Fake.responses.pop(0)\nh.dazi.ContextClient=Fake\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\nh.dazi.GOAL_WAIT_MAX_SECONDS=1\nh.hook_input = lambda: {'conversationId':'a1','continuationActive':True}\nh.hook_capture('antigravity')\nprint(json.dumps(h.read_json(p),ensure_ascii=False))")
    const lines = output.trim().split('\n')
    const result = JSON.parse(lines[0]), state = JSON.parse(lines.at(-1))
    expect(result).toMatchObject({ decision: 'continue' })
    expect(result.reason).not.toContain('不应出现在 reason')
    expect(state).toMatchObject({ cursor: 2, notified: 7 })
  })

  // The hook exercises Python startup and retry timing, so use the shared slow-child budget.
  it('Antigravity 等到时间用完、目标结束和网络重试分别处理', () => {
    const timeout = JSON.parse(run("p=h.goal_seat_file('antigravity','a1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'a1'}))\nclass Fake:\n    def goal(self,*a,**k): return {'events':[],'cursor':0,'goal':{'state':'running'}}\nh.dazi.ContextClient=Fake\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\nh.dazi.GOAL_WAIT_MAX_SECONDS=0\nh.hook_input=lambda:{'conversationId':'a1'}\nh.hook_capture('antigravity')"))
    expect(timeout.reason).toContain('没有新的事')
    const ended = run("p=h.goal_seat_file('antigravity','a1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'a1'}))\nclass Fake:\n    def goal(self,*a,**k): return {'events':[],'cursor':4,'goal':{'state':'closed'}}\nh.dazi.ContextClient=Fake\nh.hook_input=lambda:{'conversationId':'a1'}\nh.hook_capture('antigravity')\nprint(p.exists())")
    expect(ended.trim().split('\n').at(-1)).toBe('False')
    const retry = JSON.parse(run("p=h.goal_seat_file('antigravity','a1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'a1'}))\nclass Fake:\n    calls=0\n    def goal(self,*a,**k):\n        Fake.calls += 1\n        if Fake.calls == 1: raise RuntimeError('无法连接搭子')\n        return {'events':[{'text':'secret'}],'cursor':3,'goal':{'state':'running'}}\nh.dazi.ContextClient=Fake\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\nh.dazi.GOAL_WAIT_MAX_SECONDS=1\nh.hook_input=lambda:{'conversationId':'a1'}\nh.hook_capture('antigravity')"))
    expect(retry).toMatchObject({ decision: 'continue' })
    expect(retry.reason).not.toContain('secret')
  }, PYTHON_CHILD_TIMEOUT_MS)
})

describe('值守补充提示', () => {
  it('goal-wait holding 有旧活时提示继续处理', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','goal':'goal','agent':'claude','session':'c1','role':'seat','cursor':1,'notified':1}))\nclass Fake:\n    def goal(self,*a,**k): return {'events':[{'type':'task','messageId':'new','seq':2,'text':'短活'}],'holding':[{'messageId':'old','text':'长活'}],'cursor':2,'goal':{'state':'running'}}\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda c,t:t\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))")
    expect(JSON.parse(output.trim()).next).toContain('手上还有没了结的活')
  })
  it('goal wake 文案说明 holding 和结束条件', () => {
    const output = run("print(h.dazi.goal_wake_message('g1'))")
    // The same words the desktop client wakes a seat with (its zh-CN wake.prompt): the Skill is named, dazi.
    expect(output.trim()).toBe('搭子目标有新的事。请用 dazi Skill 运行 goal-wait g1 --timeout 0 取出并处理，处理完按事件里写的方式回报。返回里的 holding 是你手上还没了结的活：还有就接着做，都了结了再结束这一轮。同一个问题最多来回 3 轮，每小时发言有上限，回报不受限。')
    expect(output).toContain('返回里的 holding 是你手上还没了结的活')
    expect(output).toContain('都了结了再结束这一轮')
    expect(output).toContain('同一个问题最多来回 3 轮，每小时发言有上限，回报不受限')
  })
  it('Antigravity 唤醒文案说明 holding 和结束条件', () => {
    const output = run("import json\np=h.goal_seat_file('antigravity','wake1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'wake1'}))\nh.dazi.wait_goal_events=lambda *a, **k: ('event', {'events':[{'text':'新事'}], 'cursor':3, 'goal':{'state':'running'}, 'holding':[{'messageId':'old'}]})\nh.hook_input=lambda: {'conversationId':'wake1'}\nh.hook_capture('antigravity')")
    const result = JSON.parse(output.trim())
    expect(result).toMatchObject({ decision: 'continue' })
    expect(result.reason).toContain('返回里的 holding 是你手上还没了结的活')
    expect(result.reason).toContain('都了结了再结束这一轮')
  })
})

describe('目标命令行', () => {
  it('goal-wait 空返回后继续等待，保留事件 how、note 和 cursor', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','goal':'goal','agent':'claude','session':'c1','role':'seat','cursor':1,'notified':1}))\nclass Fake:\n    responses=[{'events':[],'cursor':2,'goal':{'state':'running'}},{'events':[{'type':'mention','messageId':'m1','seq':3,'from':{'id':'u','name':'甲'},'text':'正文','how':'按内容处理；按原话执行'}],'cursor':3,'goal':{'state':'running'}}]\n    calls=[]\n    def goal(self,*args,**kwargs): Fake.calls.append(kwargs.get('query')); return Fake.responses.pop(0)\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\na=argparse.Namespace(command='goal-wait',target='g1',timeout=1,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(json.dumps(h.read_json(p),ensure_ascii=False))\nprint(json.dumps(Fake.calls,ensure_ascii=False))")
    const lines = output.trim().split('\n'), result = JSON.parse(lines[0]), state = JSON.parse(lines[1]), calls = JSON.parse(lines[2])
    expect(result.events[0].how).toBe('按内容处理；按原话执行')
    expect(result.note).toContain('同事的原话')
    expect(state.cursor).toBe(3)
    expect(calls).toHaveLength(2)
    expect(calls[1].after).toBe(2)
  })

  it('goal-wait 原样透传 message 和未知事件类型', () => {
    const output = run("import argparse, json\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','goal':'goal','agent':'claude','session':'c1','role':'seat','cursor':1,'notified':1}))\nclass Fake:\n    def goal(self,*args,**kwargs): return {'events':[{'type':'message','messageId':'m1','seq':2,'from':{'id':'u','name':'甲'},'text':'普通消息','how':'看一眼'}, {'type':'future-unknown','messageId':'m2','seq':3,'text':'未来事件'}], 'cursor':3, 'goal':{'state':'running'}}\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.events).toEqual([
      { type: 'message', messageId: 'm1', seq: 2, from: { id: 'u', name: '甲' }, text: '普通消息', how: '看一眼' },
      { type: 'future-unknown', messageId: 'm2', seq: 3, text: '未来事件' },
    ])
  })

  it('goal-wait timeout 0 只询问一次，首次 404 保留席位', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'claude','session':'c1','role':'seat','cursor':1,'notified':1}))\nclass Fake:\n    calls=[]\n    def goal(self,*args,**kwargs): Fake.calls.append(kwargs.get('query')); return {'events':[],'cursor':1,'goal':{'state':'running'}}\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(len(Fake.calls), Fake.calls[0]['hold'])")
    const lines = output.trim().split('\n'), result = JSON.parse(lines[0])
    expect(result.next).toContain('没有新的事')
    expect(lines[1]).toBe('1 0')
    const gone = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'claude','session':'c1','role':'seat'}))\nclass Fake:\n    def goal(self,*args,**kwargs): raise RuntimeError('搭子请求失败（HTTP 404）：不存在')\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(p.exists())")
    const goneLines = gone.trim().split('\n')
    expect(JSON.parse(goneLines[0]).next).toContain('保留登记')
    expect(goneLines.at(-1)).toBe('True')
  })

  it('goal 和 goal-plan 保留席位文件，goal-leave 才删除', () => {
    const output = run("import argparse\nclass Fake:\n    def goal(self,path,method='GET',body=None,**kwargs): return {'goal':{'id':'g'},'cursor':4}\n    def call(self,*args,**kwargs): return {'groups':[]}\nh.dazi.agent_session=lambda:('claude','c1')\nh.dazi.goal_target=lambda client,target: target or 'g1'\np=h.dazi.goal_state_path('claude','c1'); p.parent.mkdir(parents=True,exist_ok=True); p.write_text(json.dumps({'group':'g1','goal':'g','agent':'claude','session':'c1','role':'lead','cursor':1,'notified':1}))\nprint(json.dumps(h.dazi.goal_command(Fake(),argparse.Namespace(command='goal',target=None))))\nprint(p.exists())\nprint(h.dazi.goal_command(Fake(),argparse.Namespace(command='goal-plan',target='g1',file=None,text='计划',hours=2)))\nprint(p.exists())\nprint(h.dazi.goal_command(Fake(),argparse.Namespace(command='goal-leave',target='g1')))\nprint(p.exists())")
    const lines = output.trim().split('\n')
    expect(lines[1]).toBe('True')
    expect(lines[2]).toContain("'id': 'g'")
    expect(lines[3]).toBe('True')
    expect(lines[5]).toBe('False')
  })

  it('goal-plan 同时提交计划文本和续期小时数', () => {
    const output = run("import argparse\nclass Fake:\n    def goal(self,path,method='GET',body=None,**kwargs): print(json.dumps(body,ensure_ascii=False)); return {}\nh.dazi.goal_target=lambda client,target:'g1'\nh.dazi.goal_command(Fake(),argparse.Namespace(command='goal-plan',target='g1',file=None,text='新的计划',hours=3))")
    expect(JSON.parse(output.trim())).toEqual({ plan: '新的计划', hours: 3 })
  })

  it('goal-wait 第二次运行从上次 cursor 继续，并重试暂时无法连接', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True,exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'claude','session':'c1','role':'seat','cursor':1,'notified':1}))\nclass Fake:\n    calls=[]\n    responses=[RuntimeError('无法连接搭子'), {'events':[{'type':'task','messageId':'m','seq':4,'from':{'id':'u','name':'甲'},'text':'x','how':'h'}],'cursor':4,'goal':{'state':'running'}}, {'events':[],'cursor':4,'goal':{'state':'running'}}]\n    def goal(self,*args,**kwargs):\n        Fake.calls.append(kwargs.get('query')); item=Fake.responses.pop(0)\n        if isinstance(item,Exception): raise item\n        return item\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\na=argparse.Namespace(command='goal-wait',target='g1',timeout=1,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(json.dumps(Fake.calls,ensure_ascii=False))")
    const lines = output.trim().split('\n'), calls = JSON.parse(lines.at(-1))
    expect(calls[1].after).toBe(1)
    expect(calls[2].after).toBe(4)
    expect(JSON.parse(lines[1]).next).toContain('没有新的事')
  })

  it('自己派活不带 at 时只生成带 Agent 的 assignee，不生成 mentions', () => {
    const output = run("import argparse\nclass Fake:\n    def call(self,path,method='GET',body=None,query=None,**kwargs):\n        if path == 'groups': return {'available':True,'groups':[{'id':'g1','name':'群','createdBy':{'name':'甲'},'lastAt':''}]}\n        print(json.dumps(body,ensure_ascii=False)); return body\nh.dazi.personal_session=lambda: (None,'', '', {'user':{'id':'u1'}}, None)\nh.dazi.sending_agent=lambda:'codex'\na=argparse.Namespace(command='group-send',target='g1',body='做事',at=None,task=True,agent='codex',reply_to=None,urgent=False,file=[],attach=[],request_id='r')\nh.dazi.group_command(Fake(),a)")
    const body = JSON.parse(output.trim())
    expect(body.assignees).toEqual([{ id: 'u1', agent: 'codex' }])
    expect(body.mentions).toEqual([])
  })
  it('group-send 的 --at 支持姓名:agent，并拒绝未知 Agent', () => {
    const output = run("import argparse,json\nh.dazi.personal_session=lambda: (None,'','',{'user':{'id':'u1'}},None)\nh.dazi.http_json=lambda *args,**kwargs: (200, {'users':[{'id':'u-feng','name':'冯小青'},{'id':'u-li','name':'李小安'}]})\nclass Fake:\n    def call(self,path,method='GET',body=None,query=None,**kwargs):\n        if path == 'groups': return {'available':True,'groups':[{'id':'g1','name':'群','createdBy':{'name':'甲'},'lastAt':''}]}\n        print(json.dumps(body,ensure_ascii=False)); return body\na=argparse.Namespace(command='group-send',target='g1',body='请看',at='冯小青:codex,李小安',task=False,agent=None,reply_to=None,urgent=False,file=[],attach=[],request_id='agent-at')\nh.dazi.group_command(Fake(),a)\ntry:\n    h.dazi.group_command(Fake(),argparse.Namespace(**{**vars(a),'at':'冯小青:foo'}))\nexcept Exception as error:\n    print(json.dumps({'error':str(error)},ensure_ascii=False))")
    const rows = output.trim().split('\n').map(line => JSON.parse(line))
    expect(rows[0]).toMatchObject({ mentions: ['u-li'], mentionAgents: [{ id: 'u-feng', agent: 'codex' }] })
    expect(rows[1].error).toContain('可选')
  })

  it('找 Codex 会跳过不支持 queue 的候选，全部失败时不登记', () => {
    const selected = JSON.parse(run("h.dazi.os.environ.pop('DAZI_CODEX_BIN',None)\nh.dazi.shutil.which=lambda name: {'codex':'first','codex.cmd':'second','codex.exe':None}.get(name)\nclass R:\n    def __init__(self,code): self.returncode=code\nh.dazi.subprocess.run=lambda command,**kwargs: R(0 if command[0]=='second' else 1)\nprint(json.dumps(h.dazi.codex_binary()))"))
    expect(selected).toBe('second')
    const failed = run("import argparse\nh.dazi.shutil.which=lambda name: 'first' if name == 'codex' else None\nclass R:\n    returncode=1\nh.dazi.subprocess.run=lambda *args,**kwargs:R()\nclass Fake:\n    called=False\n    def goal(self,*args,**kwargs): Fake.called=True; return {}\nh.dazi.ContextClient=Fake\ntry: h.dazi.agent_session=lambda:('codex','x1'); h.dazi.goal_command(Fake(),argparse.Namespace(command='goal-join',target='g1',level='act'))\nexcept Exception as e: print(str(e))\nprint(Fake.called)")
    expect(failed.trim().split('\n')[0]).toBe('这台电脑的 Codex 版本不支持待命，请升级 Codex')
    expect(failed.trim().split('\n')[1]).toBe('False')
  })

  it('Codex 启动目标时只查一次可用程序并把路径传给等待程序', () => {
    const output = run("import argparse\nh.dazi.agent_session=lambda:('codex','x1')\ncalls=[]\nh.dazi.codex_binary=lambda: calls.append(1) or 'codex-good'\nh.dazi.launch_goal_watch=lambda group,session,binary=None: calls.append((group,session,binary)) or 9\nclass Fake:\n    def goal(self,*args,**kwargs): return {'group':{'id':'g1'},'goal':{'id':'goal'},'cursor':2}\na=argparse.Namespace(command='goal-start',target='self',title='目标',done_when='',hours=24)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(json.dumps(calls,ensure_ascii=False))")
    const calls = JSON.parse(output.trim().split('\n').at(-1))
    expect(calls).toEqual([1, ['g1', 'x1', 'codex-good']])
  })

  it('拉起 Codex 等待程序前先清空旧 pid，避免子进程自退', () => {
    const output = run("p=h.goal_seat_file('codex','x1'); p.parent.mkdir(parents=True,exist_ok=True); p.write_text(json.dumps({'group':'old','pid':456,'role':'seat'}))\nseen=[]\nclass FakeProcess:\n    pid=789\ndef fake_popen(*args,**kwargs):\n    seen.append(h.read_json(p).get('pid'))\n    return FakeProcess()\nh.dazi.subprocess.Popen=fake_popen\nprint(h.dazi.launch_goal_watch('g1','x1','codex-good'))\nprint(json.dumps(seen))\nprint(json.dumps(h.read_json(p)))")
    const lines = output.trim().split('\n')
    expect(lines[0]).toBe('789')
    expect(JSON.parse(lines[1])).toEqual([null])
    expect(JSON.parse(lines[2])).toMatchObject({ pid: 789, codex: 'codex-good' })
  })

  it('process_alive 不会结束活进程，能区分结束进程', () => {
    const output = run("child=h.dazi.subprocess.Popen([sys.executable,'-c','import time; time.sleep(0.3)'])\nprint(h.dazi.process_alive(child.pid))\nchild.wait()\nprint(h.dazi.process_alive(child.pid))")
    expect(output.trim().split('\n')).toEqual(['True', 'False'])
  })

  it('小程序或钩子叫过之后，goal-wait 仍然从已取走的位置取，叫过的那件事取得到；没事时也记下读到哪了', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'claude','session':'c1','role':'seat','cursor':5,'notified':9}))\nclass Fake:\n    calls=[]\n    responses=[{'events':[{'type':'task','messageId':'m','seq':9,'from':{'id':'u','name':'甲'},'text':'叫过的那件事','how':'h'}],'cursor':9,'goal':{'state':'running'}}, {'events':[],'cursor':12,'goal':{'state':'running'}}]\n    def goal(self,*args,**kwargs): Fake.calls.append(kwargs.get('query')); return Fake.responses.pop(0)\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(json.dumps(h.read_json(p),ensure_ascii=False))\nprint(json.dumps(Fake.calls,ensure_ascii=False))")
    const lines = output.trim().split('\n'), calls = JSON.parse(lines[3]), state = JSON.parse(lines[2])
    expect(calls[0].after).toBe(5)
    expect(JSON.parse(lines[0]).events[0].text).toBe('叫过的那件事')
    expect(calls[1].after).toBe(9)
    expect(state).toMatchObject({ cursor: 12, notified: 9 })
  })

  it('小程序只看不取：从叫过的位置接着问，不重复叫同一件事', () => {
    const output = run("p=h.goal_seat_file('codex','x1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','goal':'goal','agent':'codex','session':'x1','role':'seat','cursor':5,'notified':9}))\nclass Fake:\n    calls=[]\n    def goal(self,*args,**kwargs): Fake.calls.append(kwargs.get('query')); return {'events':[],'cursor':9,'goal':{'state':'running'}}\nprint(h.dazi.wait_goal_events(Fake(),'codex','x1',p,max_seconds=0)[0])\nprint(json.dumps(Fake.calls))\nprint(json.dumps(h.read_json(p)))")
    const lines = output.trim().split('\n')
    expect(lines[0]).toBe('timeout')
    expect(JSON.parse(lines[1])[0].after).toBe(9)
    expect(JSON.parse(lines[2])).toMatchObject({ cursor: 5, notified: 9 })
  })

  it('Antigravity 的钩子遇到意料之外的错就放行，不让它空转', () => {
    const output = run("p=h.goal_seat_file('antigravity','a1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'a1'}))\ndef boom(*a,**k): raise KeyError('unforeseen')\nh.dazi.wait_goal_events=boom\nh.hook_input=lambda:{'conversationId':'a1'}\nh.hook_capture('antigravity')")
    expect(output.trim()).toBe('{}')
  })

  it('Codex 叫醒消息不含事件正文和命令行特殊字符', () => {
    const text = run("print(h.dazi.goal_wake_message('g1'))").trim()
    expect(text).not.toMatch(/[\"\n%\^&|<>]/)
    expect(text).not.toContain('任务正文')
  })

  it('两个进程并发更新席位文件不会覆盖 cursor 和 notified', () => {
    const output = run("import subprocess, sys, json\nfrom pathlib import Path\np=h.goal_seat_file('codex','parallel'); p.parent.mkdir(parents=True, exist_ok=True); h.dazi.write_json(p, {'cursor':0,'notified':0})\nworker=p.parent/'writer.py'\nworker.write_text('import sys\\nfrom pathlib import Path\\nsys.path.insert(0, '+repr(str(Path(h.dazi.__file__).parent))+' )\\nimport dazi\\nfor i in range(200): dazi.update_goal_state(sys.argv[2], {sys.argv[1]: i})\\n', encoding='utf8')\nprocs=[subprocess.Popen([sys.executable,str(worker),key,str(p)], env=dict(h.os.environ)) for key in ('cursor','notified')]\nfor child in procs:\n    if child.wait() != 0: raise AssertionError('writer failed')\nprint(json.dumps(h.read_json(p),ensure_ascii=False))")
    expect(JSON.parse(output.trim())).toMatchObject({ cursor: 199, notified: 199 })
  })

  it('goal-wait 取到结束事件：事件照常给出，同时清掉席位，不再让它回去等', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'claude','session':'c1','role':'seat','cursor':3,'notified':3}))\nclass Fake:\n    def goal(self,*args,**kwargs): return {'events':[{'type':'closed','messageId':'m','seq':4,'from':{'id':'u','name':'甲'},'text':'【目标】结束','how':'目标已结束。'}],'cursor':4,'goal':{'state':'done'}}\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda client,target: target\na=argparse.Namespace(command='goal-wait',target='g1',timeout=5,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))\nprint(p.exists())")
    const lines = output.trim().split('\n'), result = JSON.parse(lines[0])
    expect(result.events).toHaveLength(1)
    expect(result.next).toBe('目标已经结束，不用再等')
    expect(lines.at(-1)).toBe('False')
  })

  it('小程序为结束事件叫醒一次就退出，席位文件留给 goal-wait 来清', () => {
    const output = run("import os\np=h.goal_seat_file('codex','x1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','goal':'goal','agent':'codex','session':'x1','role':'seat','cursor':3,'notified':3,'pid':os.getpid(),'codex':'codex-good'}))\ncalls=[]\nclass Done:\n    returncode=0\nh.dazi.subprocess.run=lambda command,**kwargs: calls.append(command) or Done()\nwaits=[]\ndef fake_wait(*args,**kwargs):\n    waits.append(1)\n    if len(waits) > 1: raise AssertionError('must not wait again')\n    return 'event', {'events':[{'type':'closed'}],'cursor':4,'goal':{'state':'done'},'ended':True}\nh.dazi.wait_goal_events=fake_wait\nh.dazi.sending_agent=lambda: 'codex'\nh.dazi.goal_watch(None,'g1','x1')\nprint(len(calls), calls[0][1], calls[0][3])\nprint(json.dumps(h.read_json(p)))")
    const lines = output.trim().split('\n')
    expect(lines[0]).toBe('1 queue x1')
    expect(JSON.parse(lines[1])).toMatchObject({ notified: 4, cursor: 3 })
  })

  it('已经装着旧钩子的 Antigravity：自检把 Stop 的时限升到 7300 秒，别的条目不动，再自检不再改', () => {
    const config = join(dir, 'agy'); mkdirSync(config)
    const file = join(config, 'hooks.json')
    const env = { ANTIGRAVITY_CONFIG_DIR: config, CLAUDE_CONFIG_DIR: join(dir, 'no-claude'), CODEX_HOME: join(dir, 'no-codex') }
    writeFileSync(file, JSON.stringify({ 'lint-checker': { PostToolUse: [{ type: 'command', command: './lint.sh' }] } }))
    run(`h.ensure_hooks()`, env)
    // What an earlier version of the Skill installed: the same entry, with ten seconds for the Stop hook.
    const before = JSON.parse(readFileSync(file, 'utf8'))
    before.dazi.Stop[0].timeout = 10
    writeFileSync(file, JSON.stringify(before))
    expect(JSON.parse(run(`print(json.dumps(h.ensure_hooks()))`, env))).toEqual({ installed: ['antigravity'], off: false })
    const after = JSON.parse(readFileSync(file, 'utf8'))
    expect(after.dazi.Stop[0].timeout).toBe(7300)
    expect(after['lint-checker']).toEqual(before['lint-checker'])
    expect(JSON.parse(run(`print(json.dumps(h.ensure_hooks()))`, env))).toEqual({ installed: [], off: false })
  })

  it('命令行问的接口地址是对的：不分群的两个在 goals 下，其余都挂在群下', () => {
    // 真实环境里抓到过：/self 和 /mine 的后半截被丢掉，开「自己的目标」直接 404；把访问层整个换成假的测不到这一层。
    const output = run("import argparse\nc=h.dazi.ContextClient.__new__(h.dazi.ContextClient)\nseen=[]\nc.call=lambda path,method='GET',body=None,query=None,timeout=30: seen.append([method,path]) or {'goal':{'id':'goal'},'group':{'id':'g1'},'goals':[],'cursor':1}\nh.dazi.agent_session=lambda:('claude','c1')\nh.dazi.goal_command(c,argparse.Namespace(command='goal-start',target='self',title='目标',done_when='',hours=24))\nc.goal('/mine')\nc.goal('g1/goal/wait','GET',query={'after':1})\nc.goal('g1/goal/seats','POST',{})\nprint(json.dumps(seen))")
    expect(JSON.parse(output.trim())).toEqual([['POST', 'goals/self'], ['GET', 'goals/mine'], ['GET', 'groups/g1/goal/wait'], ['POST', 'groups/g1/goal/seats']])
  })

  it('Antigravity 的搭子条目在、却没有 Stop 钩子：自检补上，带够时限', () => {
    const config = join(dir, 'agy'); mkdirSync(config)
    const file = join(config, 'hooks.json')
    const env = { ANTIGRAVITY_CONFIG_DIR: config, CLAUDE_CONFIG_DIR: join(dir, 'no-claude'), CODEX_HOME: join(dir, 'no-codex') }
    run(`h.ensure_hooks()`, env)
    const partial = JSON.parse(readFileSync(file, 'utf8'))
    delete partial.dazi.Stop
    writeFileSync(file, JSON.stringify(partial))
    expect(JSON.parse(run(`print(json.dumps(h.ensure_hooks()))`, env))).toEqual({ installed: ['antigravity'], off: false })
    const after = JSON.parse(readFileSync(file, 'utf8'))
    expect(after.dazi.Stop[0]).toMatchObject({ timeout: 7300 })
    expect(after.dazi.Stop[0].command).toContain('hook capture --agent antigravity')
    // Turned off by the person: nothing is put back.
    run(`h.set_antigravity(h.antigravity_hooks(), False)`, env)
    writeFileSync(join(dir, 'hooks-off'), '')
    expect(JSON.parse(run(`print(json.dumps(h.ensure_hooks()))`, env)).installed).toEqual([])
  })

  it('席位文件的锁被别的进程占住超过时限：照常写完，不报错，也不删锁文件', () => {
    const output = run("import os, time\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); h.dazi.write_json(p, {'group':'g1','cursor':1})\nlock=open(str(p)+'.lock','a+b')\nif os.name == 'nt':\n    import msvcrt\n    lock.seek(0); msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)\nelse:\n    import fcntl\n    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)\nimport subprocess\ncode='import sys,time; sys.path.insert(0,sys.argv[1]); import dazi; t=time.monotonic(); dazi.update_goal_state(sys.argv[2],{\"cursor\":9}); dazi.remove_goal_state(sys.argv[2]+\".gone\"); print(round(time.monotonic()-t))'\nchild=subprocess.run([sys.executable,'-c',code,os.path.dirname(h.dazi.__file__),str(p)],capture_output=True,text=True,env=dict(os.environ))\nprint(child.returncode, child.stdout.strip() or child.stderr.strip()[-200:])\nprint(json.dumps(h.dazi._read_json_unlocked(p)))\nprint(os.path.exists(str(p)+'.lock'))")
    const lines = output.trim().split('\n')
    expect(lines[0]).toMatch(/^0 [5-9]$/)
    expect(JSON.parse(lines[1])).toMatchObject({ cursor: 9 })
    expect(lines[2]).toBe('True')
  }, 30000)
})


describe('第五轮值守提示', () => {
  it('Claude 席位手上还有活时，提示里仍然有把等待放回后台的那句', () => {
    const output = run("import argparse\np=h.goal_seat_file('claude','c1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'claude','session':'c1','role':'seat','cursor':1}))\nclass Fake:\n    def goal(self,*a,**k): return {'events':[{'type':'task','messageId':'new'}],'holding':[{'messageId':'old'}],'cursor':2,'goal':{'state':'running'}}\nh.dazi.ContextClient=Fake\nh.dazi.goal_target=lambda c,t:t\na=argparse.Namespace(command='goal-wait',target='g1',timeout=0,after=None)\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))")
    const next = JSON.parse(output.trim()).next
    expect(next).toContain('放回后台')
    expect(next).toContain('goal-wait g1')
    expect(next).not.toContain('不用自己等')
  })

  it('group-send 派给没加入的席位时提示这件活先排着', () => {
    const output = run("import argparse,json,io,contextlib\nh.dazi.personal_session=lambda: (None,'','',{'user':{'id':'u1'}},None)\nh.dazi.sending_agent=lambda:'codex'\nclass Fake:\n    def call(self,path,method='GET',body=None,query=None,**kwargs):\n        if path == 'groups': return {'available':True,'groups':[{'id':'g1','name':'群','createdBy':{'name':'甲'},'lastAt':''}]}\n        return {'message':{'task':{'people':[{'name':'甲','agent':'codex','seatJoined':False}]}}}\nh.dazi.ContextClient=lambda *a, **k: Fake()\nstdout, stderr = io.StringIO(), io.StringIO()\nwith contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr): code=h.dazi.main(['group-send','g1','做事','--task','--agent','codex','--request-id','r'])\nprint(json.dumps({'code':code,'stdout':stdout.getvalue(),'stderr':stderr.getvalue()},ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).message.task.people[0]).toMatchObject({ seatJoined: false })
    expect(result.stderr).toContain('这件活先排着')
  })

  it('goal-join 检查不到 Antigravity 钩子时照常登记并给出重启提示', () => {
    const output = run("import argparse,json\nh.dazi.agent_session=lambda:('antigravity','a1')\nh.dazi.antigravity_hook_recent=lambda session: False\nclass Fake:\n    def goal(self,*a,**k): return {'seat':{'goalId':'goal'},'cursor':2}\nh.dazi.goal_target=lambda c,t:t\na=argparse.Namespace(command='goal-join',target='g1',level='act')\nprint(json.dumps(h.dazi.goal_command(Fake(),a),ensure_ascii=False))")
    expect(JSON.parse(output.trim()).next).toContain('完全退出 Antigravity')
  })
})

describe('看门程序重试', () => {
  it('前三次 queue 失败、第四次成功时不重新询问服务端，只在成功后推进 notified', () => {
    const output = run("import os, json\np=h.goal_seat_file('codex','retry1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'retry1','pid':os.getpid(),'codex':'fake','cursor':1,'notified':1}))\nwaits=[]\ndef fake_wait(*args, **kwargs):\n    waits.append(1)\n    return 'event', {'events':[{'type':'task','messageId':'m','text':'正文'}], 'cursor':4, 'goal':{'state':'done'}, 'ended':True}\nh.dazi.wait_goal_events=fake_wait\nh.dazi.time.sleep=lambda seconds: None\nqueue=[]; notified_seen=[]\nclass Done: pass\ndef fake_run(command, **kwargs):\n    queue.append(command)\n    notified_seen.append(h.read_json(p).get('notified'))\n    if len(queue) < 4: raise RuntimeError('queue failed')\n    return Done()\nh.dazi.subprocess.run=fake_run\nh.dazi.sending_agent=lambda: 'codex'\nh.dazi.goal_watch(None, 'g1', 'retry1')\nprint(json.dumps({'waits':len(waits),'queue':queue,'notifiedSeen':notified_seen,'state':h.read_json(p)}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.waits).toBe(1)
    expect(result.queue).toHaveLength(4)
    expect(result.queue.every(command => command.at(-1) === result.queue[0].at(-1))).toBe(true)
    expect(result.notifiedSeen).toEqual([1, 1, 1, 1])
    expect(result.state.notified).toBe(4)
  })

  it('连续五次 queue 失败后保留看门程序，推进 notified 并在下一件事到来时继续叫醒', () => {
    const output = run("import os, json\np=h.goal_seat_file('codex','retry2'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'retry2','pid':os.getpid(),'codex':'fake','cursor':1,'notified':1}))\nwaits=[]\nresponses=[{'events':[{'type':'task','messageId':'m1','text':'第一件'}], 'cursor':4, 'goal':{'state':'running'}}, {'events':[{'type':'task','messageId':'m2','text':'第二件'}], 'cursor':8, 'goal':{'state':'done'}, 'ended':True}]\ndef fake_wait(*args, **kwargs):\n    waits.append(1)\n    return 'event', responses.pop(0)\nh.dazi.wait_goal_events=fake_wait\nh.dazi.time.sleep=lambda seconds: None\nqueue=[]; snapshot=[]\nclass Done: pass\ndef fake_run(command, **kwargs):\n    queue.append(command)\n    if len(queue) <= 5:\n        raise RuntimeError('queue failed')\n    snapshot.append((h.read_json(p).get('notified'), h.dazi._goal_error_path('retry2').exists()))\n    return Done()\nh.dazi.subprocess.run=fake_run\nh.dazi.sending_agent=lambda: 'codex'\nh.dazi.goal_watch(None, 'g1', 'retry2')\nprint(json.dumps({'waits':len(waits),'attempts':len(queue),'snapshot':snapshot,'state':h.read_json(p)}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.waits).toBe(2)
    expect(result.attempts).toBe(6)
    expect(result.snapshot).toEqual([[4, true]])
    expect(result.state.notified).toBe(8)
  })

  it('queue 重试期间席位文件被删除时立即退出，不再继续叫醒', () => {
    const output = run("import os, json\np=h.goal_seat_file('codex','retry3'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'retry3','pid':os.getpid(),'codex':'fake','cursor':1,'notified':1}))\ndef fake_wait(*args, **kwargs):\n    return 'event', {'events':[{'type':'task','messageId':'m','text':'正文'}], 'cursor':4, 'goal':{'state':'running'}}\nh.dazi.wait_goal_events=fake_wait\nh.dazi.time.sleep=lambda seconds: None\nqueue=[]\ndef fake_run(command, **kwargs):\n    queue.append(command)\n    p.unlink()\n    raise RuntimeError('queue failed')\nh.dazi.subprocess.run=fake_run\nh.dazi.sending_agent=lambda: 'codex'\nh.dazi.goal_watch(None, 'g1', 'retry3')\nprint(json.dumps({'attempts':len(queue),'exists':p.exists()}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result).toEqual({ attempts: 1, exists: false })
  })

  it('Codex 排队后长时间没有取走时只用一次 exec resume，并清掉其他 Agent 环境变量', () => {
    const output = run(String.raw`import os, json, sys, time
p=h.goal_seat_file('codex','fallback1'); p.parent.mkdir(parents=True, exist_ok=True)
capture=p.parent/'codex-capture.json'
fake_py=p.parent/'fake-codex.py'
fake_py.write_text("#!" + sys.executable + "\nimport json, os, sys\njson.dump({'args':sys.argv[1:], 'stdin':sys.stdin.read(), 'env':{key:os.environ.get(key) for key in ('CLAUDECODE','ANTHROPIC_API_KEY','CODEX_COMPANION','DAZI_SESSION_ID')}}, open(" + repr(str(capture)) + ", 'w'), ensure_ascii=False)")
if os.name == 'nt':
    fake=p.parent/'fake-codex.cmd'
    fake.write_text('@"' + sys.executable.replace('\\', '/') + '" "' + str(fake_py).replace('\\', '/') + '" %*\n')
else:
    fake=fake_py; fake.chmod(0o755)
p.write_text(json.dumps({'group':'g1','session':'fallback1','pid':os.getpid(),'codex':str(fake),'cursor':1,'notified':1}))
clock=[1000]
h.dazi.time.time=lambda: clock[0]
waits=[]
def fake_wait(*args, **kwargs):
    waits.append(1)
    if len(waits) == 2: clock[0]=1181
    if len(waits) == 3: time.sleep(0.2)
    if len(waits) < 3: return 'event', {'events':[{'type':'task','messageId':'m','text':'正文'}], 'cursor':4, 'goal':{'state':'running'}}
    return 'ended', {'goal':{'state':'closed'}}
h.dazi.wait_goal_events=fake_wait
class Done:
    returncode=0
h.dazi.subprocess.run=lambda command, **kwargs: Done()
h.dazi.sending_agent=lambda: 'codex'
h.dazi.os.environ.update({'CLAUDECODE':'1','ANTHROPIC_API_KEY':'redacted','CODEX_COMPANION':'1','DAZI_SESSION_ID':'wrong'})
h.dazi.goal_watch(None, 'g1', 'fallback1')
for _ in range(40):
    if capture.exists(): break
    time.sleep(0.05)
captured=json.loads(capture.read_text())
print(json.dumps({'captured':captured, 'waits':len(waits), 'exists':p.exists()}, ensure_ascii=False))`)
    const result = JSON.parse(output.trim())
    expect(result.captured.args).toEqual(['exec', 'resume', '--skip-git-repo-check', 'fallback1', '-'])
    expect(result.captured.stdin).toContain('goal-wait g1 --timeout 0')
    expect(result.captured.env.CLAUDECODE).toBeNull()
    expect(result.captured.env.ANTHROPIC_API_KEY).toBeNull()
    expect(result.captured.env.CODEX_COMPANION).toBeNull()
    expect(result.captured.env.DAZI_SESSION_ID).toBeNull()
    expect(result.waits).toBe(3)
  })

  // 实测：会话目录既不是 git 仓库也没被信任时，exec resume 直接退出 1（Not inside a trusted directory…），日志只看到「已退出：1」。
  it.each([
    ['new', [['exec', 'resume', '--skip-git-repo-check', 's1', '-']]],
    ['old', [['exec', 'resume', '--skip-git-repo-check', 's1', '-'], ['exec', 'resume', 's1', '-']]],
    ['fail', [['exec', 'resume', '--skip-git-repo-check', 's1', '-']]],
  ])('叫醒在会话原目录里跑，默认带 --skip-git-repo-check，老版本 Codex 不认就去掉马上再叫一次（%s）', (mode, expected) => {
    const result = JSON.parse(run(String.raw`import os, json, sys
v=h.dazi
mode=${JSON.stringify(mode)}
p=v.goal_state_path('codex','s1'); root=p.parent; root.mkdir(parents=True, exist_ok=True)
work=root.parent/'session-folder'; work.mkdir(parents=True, exist_ok=True)
capture=root/'codex-calls.jsonl'
fake_py=root/'fake-codex.py'
fake_py.write_text("import json, os, sys\nmode=" + repr(mode) + "\nflag='--skip-git-repo-check'\nif '--help' in sys.argv:\n    print('Usage: codex exec resume [OPTIONS]')\n    sys.exit(0)\nopen(" + repr(str(capture)) + ", 'a').write(json.dumps({'args':sys.argv[1:], 'cwd':os.getcwd()}) + '\\n')\nsys.stdin.read()\nif mode == 'old' and flag in sys.argv:\n    sys.stderr.write(\"error: unexpected argument '\" + flag + \"' found\\n\"); sys.exit(2)\nif mode == 'fail':\n    sys.stderr.write('Not inside a trusted directory and ' + flag + ' was not specified.\\n'); sys.exit(1)\n")
if os.name == 'nt':
    fake=root/'fake-codex.cmd'
    fake.write_text('@"' + sys.executable.replace('\\', '/') + '" "' + str(fake_py).replace('\\', '/') + '" %*\n')
else:
    fake=root/'fake-codex'; fake.write_text('#!/bin/sh\nexec "' + sys.executable + '" "' + str(fake_py) + '" "$@"\n'); fake.chmod(0o755)
v.write_json(p,{'group':'g1','goal':'goal1','session':'s1','pid':os.getpid(),'wake':'resume','codex':str(fake),'cwd':str(work),'cursor':1,'notified':1})
v.time.time=lambda: 1000
v.sending_agent=lambda: 'codex'
started=[]; original=v._start_codex_resume
def recorded(*args):
    process=original(*args); started.append(process); return process
v._start_codex_resume=recorded
asked=[0]
def fake_wait(*args, **kwargs):
    asked[0]+=1
    if asked[0]==1:
        return 'event', {'events':[{'type':'task','messageId':'m','text':'正文'}],'cursor':4,'goal':{'state':'running'}}
    if started and started[-1].poll() is None:
        started[-1].wait(timeout=60)
    if asked[0] < (4 if mode=='old' else 3):
        return 'timeout', {}
    return 'ended', {'goal':{'state':'closed'}}
v.wait_goal_events=fake_wait
v.goal_watch(None,'g1','s1')
calls=[json.loads(line) for line in capture.read_text().splitlines()]
print(json.dumps({'args':[c['args'] for c in calls], 'sameCwd':[os.path.samefile(c['cwd'], work) for c in calls], 'log':(root/'goal-watch.log').read_text(encoding='utf8')}, ensure_ascii=False))`).trim())
    expect(result.args).toEqual(expected)
    expect(result.sameCwd).toEqual(expected.map(() => true))
    if (mode === 'old') expect(result.log).toContain('不认 --skip-git-repo-check，去掉后马上再叫一次')
    if (mode === 'fail') expect(result.log).toContain('已退出：1（Not inside a trusted directory')
    if (mode !== 'fail') expect(result.log).not.toContain('已退出：1')
  })

  it('登记看门程序时记下会话原来的目录：先用 Codex 会话记录里的，没有就留加入时的，都不在就不记', () => {
    const result = JSON.parse(run(String.raw`import os, json
v=h.dazi
class Watch:
    pid=os.getpid()
v.subprocess.Popen=lambda *a, **k: Watch()
v.process_alive=lambda pid: False
recorded=v.Path(v.home())/'from-record'; recorded.mkdir()
joined=v.Path(v.home())/'from-join'; joined.mkdir()
rollouts=v.Path(os.environ['CODEX_HOME'])/'sessions'/'today'; rollouts.mkdir(parents=True)
(rollouts/'rollout-today-r1.jsonl').write_text(json.dumps({'payload':{'originator':'codex_exec','cwd':str(recorded)}}))
(rollouts/'rollout-today-r2.jsonl').write_text(json.dumps({'payload':{'originator':'codex_exec'}}))
out={}
for session, cwd in (('r1', str(joined)), ('r2', str(joined)), ('r3', str(joined/'gone'))):
    p=v.goal_state_path('codex', session)
    v.write_json(p, {'group':'g','session':session,'cwd':cwd})
    v.launch_goal_watch('g', session, 'fake')
    got=v.read_json(p).get('cwd')
    out[session]=None if got is None else ('record' if os.path.samefile(got, recorded) else 'join' if os.path.samefile(got, joined) else got)
print(json.dumps(out))`).trim())
    expect(result).toEqual({ r1: 'record', r2: 'join', r3: null })
  })

  // 实测：11-21 留下的 goal-watch.error 在两天后别的群、别的会话（连 Claude 加入时）都被当作 watchWarning 返回。
  it('看门程序的报错只交给它自己的会话，而且只交一次；旧格式的只交给 Codex 一次', () => {
    const result = JSON.parse(run(String.raw`import json
v=h.dazi
who=['codex','sA']
v.agent_session=lambda: tuple(who)
v.goal_set_error('sA 的看门程序坏了', 'sA')
seen=[]
who[1]='sB'; seen.append(v.goal_last_error())
who[:]=['claude','c1']; seen.append(v.goal_last_error())
who[:]=['codex','sA']; seen.append(v.goal_last_error()); seen.append(v.goal_last_error())
(v.home()/'goals'/'goal-watch.error').write_text('旧格式的报错', encoding='utf8')
who[:]=['claude','c1']; seen.append(v.goal_last_error())
who[:]=['codex','sZ']; seen.append(v.goal_last_error()); seen.append(v.goal_last_error())
v.goal_set_error('sB 的', 'sB'); v.goal_clear_error('sA'); kept=v._goal_error_path('sB').exists()
v.goal_clear_error('sB'); cleared=not v._goal_error_path('sB').exists()
print(json.dumps({'seen':seen,'kept':kept,'cleared':cleared}, ensure_ascii=False))`).trim())
    expect(result.seen).toEqual(['', '', 'sA 的看门程序坏了', '', '', '旧格式的报错', ''])
    expect(result.kept).toBe(true)
    expect(result.cleared).toBe(true)
  })

  // 评审：错误都写进同一个 goal-watch.error，两个看门程序同时失败会互相覆盖。
  it('两个看门程序同时报错互不覆盖：先后写、同时写，各自的会话都能拿到自己的那条', () => {
    const result = JSON.parse(run(String.raw`import json, threading
v=h.dazi
who=['codex','sA']
v.agent_session=lambda: tuple(who)
v.goal_set_error('A 坏了', 'sA')
v.goal_set_error('B 坏了', 'sB')
seen={}
for s in ('sA','sB'):
    who[1]=s; seen[s]=v.goal_last_error()
sessions=['t%d' % i for i in range(8)]
gate=threading.Barrier(len(sessions))
def fail(s):
    gate.wait(); v.goal_set_error(s + ' 坏了', s)
threads=[threading.Thread(target=fail, args=(s,)) for s in sessions]
for t in threads: t.start()
for t in threads: t.join()
together={}
for s in sessions:
    who[1]=s; together[s]=v.goal_last_error()
print(json.dumps({'seen':seen,'together':together}, ensure_ascii=False))`).trim())
    expect(result.seen).toEqual({ sA: 'A 坏了', sB: 'B 坏了' })
    expect(result.together).toEqual(Object.fromEntries([...Array(8).keys()].map(i => [`t${i}`, `t${i} 坏了`])))
  })

  // 评审：读和删不是一步，两条同时跑的 goal 命令可能都读到同一条、都当警告返回。
  it('两条 goal 命令同时取同一个会话的报错，只有一条拿到', () => {
    const result = JSON.parse(run(String.raw`import json, threading
v=h.dazi
v.agent_session=lambda: ('codex','sA')
# 构造交错：第一条刚读到报错文件、还没删，第二条就整条跑完。
v.goal_set_error('坏了', 'sA')
got=[]
original=v._goal_error_read
nested=[False]
def interleaved(path, *args, **kwargs):
    data=original(path, *args, **kwargs)
    if not nested[0]:
        nested[0]=True
        got.append(v.goal_last_error())
    return data
v._goal_error_read=interleaved
got.append(v.goal_last_error())
v._goal_error_read=original
# 真并发：每轮两个线程同时取，二十轮。
rounds=[]
for i in range(20):
    v.goal_set_error('第 %d 次' % i, 'sA')
    gate=threading.Barrier(2); out=[]
    def take():
        gate.wait(); out.append(v.goal_last_error())
    threads=[threading.Thread(target=take) for _ in range(2)]
    for t in threads: t.start()
    for t in threads: t.join()
    rounds.append(sorted(out))
print(json.dumps({'interleaved':sorted(got),'rounds':rounds}, ensure_ascii=False))`).trim())
    expect(result.interleaved).toEqual(['', '坏了'])
    expect(result.rounds).toEqual([...Array(20).keys()].map(i => ['', `第 ${i} 次`]))
  })

  // 实测：客户端叫醒的 Codex 会话一跑 goal-wait，就先把自己的看门程序拉回来；看门程序从取之前的位置看，又叫了这个会话一次。
  // 第二轮评审：拉回挪到取完之后，goal-wait 抛错、超时、被 Ctrl-C 打断时就没人拉，席位无人值守。
  it.each([
    ['return', [['other', 1], 'wait', ['s1', 4]], 4],
    ['raise', [['other', 1], 'wait', ['s1', 1]], 1],
    ['interrupt', [['other', 1], 'wait', ['s1', 1]], 1],
  ])('Codex 会话自己的 goal-wait 不管怎么结束都拉回自己的看门程序：正常取完从新位置看，出错或被打断从原位置看（%s）', (how, expected, cursor) => {
    const result = JSON.parse(run(String.raw`import argparse, json, os
v=h.dazi
how=${JSON.stringify(how)}
v.agent_session=lambda: ('codex','s1')
v.goal_target=lambda client, target: 'g'
# A watcher brought back is running from then on, as launch_goal_watch records its pid: only the dead pid 999999 is down.
alive=set()
v.process_alive=lambda pid: pid in alive
for session in ('s1','other'):
    v.write_json(v.goal_state_path('codex', session), {'group':'g','goal':'goal1','agent':'codex','session':session,'role':'seat','cursor':1,'notified':1,'pid':999999,'codex':'fake'})
launched=[]
def launch(target, session, binary=None):
    p=v.goal_state_path('codex', session)
    launched.append([session, v.read_json(p).get('cursor')])
    pid=100000+len(launched); alive.add(pid); v.update_goal_state(p, {'pid': pid})
v.launch_goal_watch=launch
def wait(*args, **kwargs):
    launched.append('wait')
    if how == 'raise': raise RuntimeError('搭子请求失败（HTTP 502）')
    if how == 'interrupt': raise KeyboardInterrupt()
    return 'event', {'events':[{'type':'task','messageId':'m'}],'cursor':4,'goal':{'state':'running'}}
v.wait_goal_events=wait
ended=None
try:
    v.goal_command(None, argparse.Namespace(command='goal-wait', target='g', timeout=0, after=None))
except BaseException as error:
    ended=type(error).__name__
print(json.dumps({'launched':launched,'ended':ended,'cursor':v.read_json(v.goal_state_path('codex','s1')).get('cursor')}))`).trim())
    // 别的席位在等待开始前补拉一次，之后已在跑就不再拉；自己的只在这次等待结束后拉一次（正常取完时 cursor 已经是 4）。出错照样往外抛。
    expect(result.launched).toEqual(expected)
    expect(result.cursor).toBe(cursor)
    expect(result.ended).toBe({ return: null, raise: 'RuntimeError', interrupt: 'KeyboardInterrupt' }[how])
  })

  // 门禁：Linux 容器里目录按哈希枚举，Windows 按名字，补拉的先后跟着变。
  it('补拉看门程序按席位文件名的顺序，不随目录枚举的顺序变', () => {
    const result = JSON.parse(run(String.raw`import json
v=h.dazi
v.process_alive=lambda pid: False
for session in ('m','z','a'):
    v.write_json(v.goal_state_path('codex', session), {'group':'g','goal':'goal1','agent':'codex','session':session,'role':'seat','cursor':1,'notified':1,'pid':999999,'codex':'fake'})
real=v.home()
class Listing:
    # Hands the files out the other way round, as a filesystem that does not list by name may.
    def __init__(self, path): self.path=path
    def glob(self, pattern): return list(reversed(sorted(self.path.glob(pattern))))
class Home:
    def __truediv__(self, name): return Listing(real / name)
v.home=lambda: Home()
launched=[]
v.launch_goal_watch=lambda target, session, binary=None: launched.append(session)
v.revive_codex_watchers()
print(json.dumps(launched))`).trim())
    expect(result).toEqual(['a', 'm', 'z'])
  })

  it('goal-wait 被强杀来不及收尾时，下一条目标命令或钩子把看门程序拉起来', () => {
    const result = JSON.parse(run(String.raw`import argparse, json, os
v=h.dazi
v.process_alive=lambda pid: False
v.goal_target=lambda client, target: 'g'
# 被强杀后的样子：席位文件在，看门程序不在，waitPid 还留着。
v.write_json(v.goal_state_path('codex','s1'), {'group':'g','goal':'goal1','agent':'codex','session':'s1','role':'seat','cursor':3,'notified':3,'pid':999999,'waitPid':999998,'codex':'fake'})
launched=[]
def launch(target, session, binary=None):
    launched.append(session)
v.launch_goal_watch=launch
class Client:
    def goal(self, *args, **kwargs): return {'goal':{'id':'goal1','state':'running'}}
out={}
v.agent_session=lambda: ('codex','s1')
v.goal_command(Client(), argparse.Namespace(command='goal', target='g'))
out['goal']=list(launched); launched.clear()
class Stop(Exception): pass
h.hook_input=lambda: {'session_id':'other'}
def stop(*args, **kwargs): raise Stop()
h.goal_seat_file=stop
try: h.hook_recall('claude')
except Stop: pass
out['recall']=list(launched); launched.clear()
h.hook_input=stop
try: h.hook_capture('claude')
except Stop: pass
out['capture']=list(launched)
print(json.dumps(out))`).trim())
    expect(result).toEqual({ goal: ['s1'], recall: ['s1'], capture: ['s1'] })
  })
  it('新起的看门程序第一次看带 fresh，请求成功以后就不再带', () => {
    const result = JSON.parse(run(String.raw`import json, os
v=h.dazi
p=v.goal_state_path('codex','s1')
v.write_json(p, {'group':'g','goal':'goal1','session':'s1','cursor':1,'notified':1})
asked=[]
class Client:
    def __init__(self): self.calls=0
    def goal(self, path, method, query=None, timeout=None):
        asked.append(query.get('fresh'))
        self.calls+=1
        if self.calls == 1: raise RuntimeError('搭子请求失败（HTTP 502）')
        return {'events':[], 'cursor':1, 'goal':{'state':'running'}}
v.time.sleep=lambda seconds: None
client=Client()
v.wait_goal_events(client, 'codex', 's1', p, max_seconds=0, fresh=True)
v.wait_goal_events(client, 'codex', 's1', p, max_seconds=0, fresh=True)
v.wait_goal_events(client, 'codex', 's1', p, max_seconds=0)
passed=[]
v.write_json(p, {'group':'g','goal':'goal1','session':'s1','pid':os.getpid(),'cursor':1,'notified':1,'codex':'fake'})
replies=[None, {'events':[],'cursor':1,'goal':{'state':'running'}}, {'goal':{'state':'closed'}}]
def wait(*args, **kwargs):
    passed.append(kwargs.get('fresh'))
    reply=replies.pop(0)
    return ('ended' if not replies else 'timeout'), reply
v.wait_goal_events=wait
v.sending_agent=lambda: 'codex'
v.goal_watch(None, 'g', 's1')
print(json.dumps({'asked':asked,'passed':passed}))`).trim())
    // 失败的那次不算：下一次照样带；成功以后不带。看门程序那边同理。
    expect(result.asked).toEqual([1, 1, null])
    expect(result.passed).toEqual([true, true, false])
  })

  it('兜底进程清理会结束真实进程树中的孙进程', () => {
    const output = run(String.raw`import json, os, signal, subprocess, sys, time
root=h.goal_seat_file('codex','tree-direct').parent
root.mkdir(parents=True, exist_ok=True)
pid_file=root/'grandchild.pid'
fake_py=root/'fake-tree.py'
fake_py.write_text("#!" + sys.executable + "\nimport subprocess,sys,time\nchild=subprocess.Popen([sys.executable,'-c','import time; time.sleep(600)'])\nopen(" + repr(str(pid_file)) + ",'w').write(str(child.pid))\ntime.sleep(600)\n")
if os.name == 'nt':
    fake=root/'fake-tree.cmd'
    fake.write_text('@"' + sys.executable + '" "' + str(fake_py) + '" %*\n')
else:
    fake=fake_py
    fake.chmod(0o755)
process=None
child_pid=None
try:
    process=h.dazi._start_codex_resume(str(fake), 'tree-direct', '唤醒')
    for _ in range(100):
        if pid_file.exists(): break
        time.sleep(0.05)
    if not pid_file.exists(): raise RuntimeError('孙进程没有启动')
    child_pid=int(pid_file.read_text())
    h.dazi._stop_codex_resume(process, '真实进程树测试')
    for _ in range(120):
        if not h.dazi.process_alive(process.pid) and not h.dazi.process_alive(child_pid): break
        time.sleep(0.05)
    print(json.dumps({'parentAlive': h.dazi.process_alive(process.pid), 'childAlive': h.dazi.process_alive(child_pid)}))
finally:
    h.dazi._stop_codex_resume(process, '测试清理')
    if child_pid and h.dazi.process_alive(child_pid):
        if os.name == 'nt': subprocess.run(['taskkill','/PID',str(child_pid),'/T','/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else: os.kill(child_pid, signal.SIGKILL)`)
    const result = JSON.parse(output.trim())
    expect(result).toEqual({ parentAlive: false, childAlive: false })
  }, PYTHON_CHILD_TIMEOUT_MS)

  it('goal-watch 在异常和 KeyboardInterrupt 退出时清理真实兜底进程', () => {
    const output = run(String.raw`import json, os, signal, subprocess, sys, time
def scenario(name, exception):
    root=h.goal_seat_file('codex',name).parent
    root.mkdir(parents=True, exist_ok=True)
    pid_file=root/(name+'.grandchild.pid')
    fake_py=root/(name+'.py')
    fake_py.write_text("#!" + sys.executable + "\nimport subprocess,sys,time\nchild=subprocess.Popen([sys.executable,'-c','import time; time.sleep(600)'])\nopen(" + repr(str(pid_file)) + ",'w').write(str(child.pid))\ntime.sleep(600)\n")
    if os.name == 'nt':
        fake=root/(name+'.cmd')
        fake.write_text('@"' + sys.executable + '" "' + str(fake_py) + '" %*\n')
    else:
        fake=fake_py
        fake.chmod(0o755)
    state_path=h.goal_seat_file('codex',name)
    state_path.write_text(json.dumps({'group':'g1','session':name,'pid':os.getpid(),'codex':str(fake),'cursor':1,'notified':1,'fallbackNotified':4,'fallbackStarted':time.time()-h.dazi.GOAL_CODEX_RESUME_AFTER_SECONDS-1,'fallbackAttempted':False}))
    def failing_wait(*args, **kwargs):
        for _ in range(100):
            if pid_file.exists(): break
            time.sleep(0.05)
        if not pid_file.exists(): raise RuntimeError('孙进程没有启动')
        if exception == 'keyboard': raise KeyboardInterrupt()
        raise RuntimeError('等待测试异常')
    h.dazi.wait_goal_events=failing_wait
    h.dazi.sending_agent=lambda: 'codex'
    started=[]
    original_start=h.dazi._start_codex_resume
    def capture_start(*args):
        process=original_start(*args)
        started.append(process)
        return process
    h.dazi._start_codex_resume=capture_start
    caught=None
    try:
        h.dazi.goal_watch(None, 'g1', name)
    except BaseException as error:
        caught=type(error).__name__
    process=started[0] if started else None
    child_pid=int(pid_file.read_text())
    for _ in range(120):
        if not h.dazi.process_alive(process.pid) and not h.dazi.process_alive(child_pid): break
        time.sleep(0.05)
    result={'caught':caught,'parentAlive':h.dazi.process_alive(process.pid) if process else True,'childAlive':h.dazi.process_alive(child_pid)}
    if h.dazi.process_alive(child_pid):
        if os.name == 'nt': subprocess.run(['taskkill','/PID',str(child_pid),'/T','/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            try: os.kill(child_pid, signal.SIGKILL)
            except ProcessLookupError: pass
    return result
print(json.dumps({'exception':scenario('tree-exception','error'),'keyboard':scenario('tree-keyboard','keyboard')}))`)
    const result = JSON.parse(output.trim())
    expect(result.exception).toMatchObject({ caught: 'RuntimeError', childAlive: false })
    expect(result.keyboard).toMatchObject({ caught: 'KeyboardInterrupt', childAlive: false })
  }, PYTHON_CHILD_TIMEOUT_MS)

  it.skipIf(process.platform === 'win32')('POSIX 进程退出但尚未回收时 process_alive 视为已结束', () => {
    const output = run(String.raw`import json, os, subprocess, sys, time
child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(0.05)'])
for _ in range(100):
    stat_path=f'/proc/{child.pid}/stat'
    if os.path.exists(stat_path) and ' Z ' in open(stat_path).read(): break
    time.sleep(0.01)
print(json.dumps({'alive':h.dazi.process_alive(child.pid)}))
os.waitpid(child.pid, 0)`)
    expect(JSON.parse(output.trim())).toEqual({ alive: false })
  })

  it('兜底进程在席位取走通知后被结束并等待回收', () => {
    const output = run("import os, json\np=h.goal_seat_file('codex','cleanup-cursor'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'cleanup-cursor','pid':os.getpid(),'codex':'fake','cursor':1,'notified':4,'fallbackNotified':4,'fallbackStarted':1,'fallbackAttempted':False}))\nclass Proc:\n    killed=0; waited=0\n    def poll(self): return None\n    def kill(self): self.killed += 1\n    def wait(self, timeout=None): self.waited += 1\nproc=Proc(); h.dazi._start_codex_resume=lambda *a: proc\nwaits=[]\ndef fake_wait(*args, **kwargs):\n    waits.append(1)\n    if len(waits)==1:\n        h.dazi.update_goal_state(p, {'cursor':4})\n        return 'timeout', None\n    return 'ended', {'goal':{'state':'closed'}}\nh.dazi.wait_goal_events=fake_wait\nh.dazi.time.sleep=lambda _: None\nh.dazi.sending_agent=lambda: 'codex'\nh.dazi.goal_watch(None, 'g1', 'cleanup-cursor')\nprint(json.dumps({'killed':proc.killed,'waited':proc.waited,'waits':len(waits)}, ensure_ascii=False))")
    expect(JSON.parse(output.trim())).toMatchObject({ killed: 1, waited: 1, waits: 2 })
  })

  it('兜底进程超时被结束并记录日志，活动中的一轮不会启动兜底', () => {
    const output = run("import os, json, time\ndef scenario(name, turn=None):\n    p=h.goal_seat_file('codex',name); p.parent.mkdir(parents=True, exist_ok=True); state={'group':'g1','session':name,'pid':os.getpid(),'codex':'fake','cursor':1,'notified':4,'fallbackNotified':4,'fallbackStarted':time.time()-h.dazi.GOAL_CODEX_RESUME_MAX_SECONDS-1,'fallbackAttempted':False}\n    if turn:\n        state['turn']=turn\n        state['turnAt']=time.time()\n    p.write_text(json.dumps(state))\n    class Proc:\n        killed=0; waited=0\n        def poll(self): return None\n        def kill(self): self.killed += 1\n        def wait(self, timeout=None): self.waited += 1\n    proc=Proc(); starts=[]; logs=[]\n    h.dazi._start_codex_resume=lambda *a: (starts.append(1) or proc)\n    h.dazi.goal_log=lambda text: logs.append(text)\n    clock=[time.time()]; h.dazi.time.time=lambda: clock[0]\n    calls=[]\n    def fake_wait(*args, **kwargs):\n        calls.append(1)\n        clock[0] += h.dazi.GOAL_CODEX_RESUME_MAX_SECONDS + 1\n        return ('timeout', None) if len(calls)==1 else ('ended', {'goal':{'state':'closed'}})\n    h.dazi.wait_goal_events=fake_wait; h.dazi.time.sleep=lambda _: None; h.dazi.sending_agent=lambda: 'codex'\n    h.dazi.goal_watch(None, 'g1', name)\n    return {'killed':proc.killed,'waited':proc.waited,'starts':len(starts),'timeoutLog':any('超时' in line for line in logs)}\nprint(json.dumps({'timeout':scenario('cleanup-timeout'),'active':scenario('cleanup-active','active')}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.timeout).toMatchObject({ killed: 1, waited: 1, starts: 1, timeoutLog: true })
    expect(result.active).toMatchObject({ killed: 0, waited: 0, starts: 0, timeoutLog: false })
  })

  it('兜底进程在目标结束或席位文件删除时被结束并等待回收', () => {
    const output = run("import os, json, time\ndef scenario(name, remove=False):\n    p=h.goal_seat_file('codex',name); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':name,'pid':os.getpid(),'codex':'fake','cursor':1,'notified':4,'fallbackNotified':4,'fallbackStarted':time.time()-h.dazi.GOAL_CODEX_RESUME_AFTER_SECONDS-1,'fallbackAttempted':False}))\n    class Proc:\n        killed=0; waited=0\n        def poll(self): return None\n        def kill(self): self.killed += 1\n        def wait(self, timeout=None): self.waited += 1\n    proc=Proc(); h.dazi._start_codex_resume=lambda *a: proc\n    calls=[]\n    def fake_wait(*args, **kwargs):\n        calls.append(1)\n        if remove: p.unlink()\n        return ('timeout', None) if remove else ('ended', {'goal':{'state':'closed'}})\n    h.dazi.wait_goal_events=fake_wait; h.dazi.time.sleep=lambda _: None; h.dazi.sending_agent=lambda: 'codex'\n    h.dazi.goal_watch(None, 'g1', name)\n    return {'killed':proc.killed,'waited':proc.waited,'calls':len(calls)}\nprint(json.dumps({'ended':scenario('cleanup-ended'),'deleted':scenario('cleanup-deleted',True)}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.ended).toMatchObject({ killed: 1, waited: 1, calls: 1 })
    expect(result.deleted).toMatchObject({ killed: 1, waited: 1, calls: 1 })
  })

  it('找不到 Codex 时看门程序继续等待，不因不支持 exec resume 退出', () => {
    const output = run("import os, json\np=h.goal_seat_file('codex','missing-codex'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'missing-codex','pid':os.getpid(),'cursor':0,'notified':0}))\nh.dazi.codex_binary=lambda: None\nh.dazi.time.sleep=lambda _: None\nlogs=[]; h.dazi.goal_log=lambda text: logs.append(text)\ncalls=[]\ndef fake_wait(*args, **kwargs):\n    calls.append(1)\n    return ('timeout', None) if len(calls)==1 else ('ended', {'goal':{'state':'closed'}})\nh.dazi.wait_goal_events=fake_wait; h.dazi.sending_agent=lambda: 'codex'\nh.dazi.goal_watch(None, 'g1', 'missing-codex')\nprint(json.dumps({'calls':len(calls),'unsupported':any('不支持待命' in line for line in logs)}, ensure_ascii=False))")
    expect(JSON.parse(output.trim())).toEqual({ calls: 2, unsupported: true })
  })
})

describe('长历史取活', () => {
  it('goal-wait timeout 0 跨越服务端分页上限后继续查询并保留游标', () => {
    const output = run("import argparse, json\nh.dazi.agent_session=lambda: ('codex','long-scan')\nh.dazi.goal_target=lambda client, target: target\np=h.goal_seat_file('codex','long-scan'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'codex','session':'long-scan','role':'seat','cursor':0,'notified':0}))\nclass Fake:\n    calls=[]\n    responses=[\n        {'events':[], 'cursor':100, 'scanMore':True, 'goal':{'state':'running'}},\n        {'events':[], 'cursor':200, 'scanMore':True, 'goal':{'state':'running'}},\n        {'events':[{'type':'task','messageId':'m','text':'长历史任务'}], 'cursor':250, 'goal':{'state':'running'}},\n    ]\n    def goal(self, *args, **kwargs):\n        Fake.calls.append(kwargs['query'].copy())\n        return Fake.responses.pop(0)\nargs=argparse.Namespace(command='goal-wait', target='g1', timeout=0, after=None)\nresult=h.dazi.goal_command(Fake(), args)\nprint(json.dumps({'result':result,'calls':Fake.calls,'state':h.read_json(p)}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.result.events).toHaveLength(1)
    expect(result.result.events[0].text).toBe('长历史任务')
    expect(result.calls.map(call => call.after)).toEqual([0, 100, 200])
    expect(result.calls.every(call => call.hold === 0)).toBe(true)
    expect(result.state.cursor).toBe(250)
  })

  it('goal-wait 连续未翻完达到总次数上限后停止，不陷入死循环', () => {
    const output = run("import json\nh.dazi.GOAL_WAIT_MAX_SCAN_CONTINUATIONS=3\np=h.goal_seat_file('codex','scan-limit'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','agent':'codex','session':'scan-limit','role':'seat','cursor':0,'notified':0}))\nclass Fake:\n    calls=[]\n    def goal(self, *args, **kwargs):\n        Fake.calls.append(kwargs['query'].copy())\n        return {'events':[], 'cursor':len(Fake.calls)*100, 'scanMore':True, 'goal':{'state':'running'}}\nstatus, result=h.dazi.wait_goal_events(Fake(), 'codex', 'scan-limit', p, max_seconds=0, peek=False)\nprint(json.dumps({'status':status,'calls':len(Fake.calls),'result':result}, ensure_ascii=False))")
    const result = JSON.parse(output.trim())
    expect(result.status).toBe('timeout')
    expect(result.calls).toBe(4)
    expect(result.result.scanLimit).toBe(true)
    expect(result.result.cursor).toBe(400)
  })
})

describe('第六轮命令行请求', () => {
  it('看门程序和钩子的请求带 peek=1，Agent 自己的 goal-wait 带 peek=0', () => {
    const output = run("import argparse, os, json\ncalls=[]\nclass Fake:\n    def goal(self, *args, **kwargs):\n        calls.append({'agent': kwargs['query']['agent'], 'peek': kwargs['query']['peek']})\n        return {'events':[{'type':'closed','messageId':'m','seq':2,'text':'结束'}], 'cursor':2, 'goal':{'state':'done'}}\nfake=Fake()\nh.dazi.goal_client=lambda: fake\nh.dazi.subprocess.run=lambda *a, **k: None\nh.dazi.sending_agent=lambda: 'codex'\np=h.goal_seat_file('codex','watch1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'watch1','pid':os.getpid(),'codex':'fake'}))\nh.dazi.goal_watch(None, 'g1', 'watch1')\np=h.goal_seat_file('antigravity','hook1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'hook1'}))\nh.hook_input=lambda: {'conversationId':'hook1'}\nh.hook_capture('antigravity')\np=h.goal_seat_file('claude','wait1'); p.parent.mkdir(parents=True, exist_ok=True); p.write_text(json.dumps({'group':'g1','session':'wait1','agent':'claude','role':'seat','cursor':1}))\nh.dazi.agent_session=lambda: ('claude','wait1')\nh.dazi.goal_target=lambda c,t: t\na=argparse.Namespace(command='goal-wait', target='g1', timeout=0, after=None)\nh.dazi.goal_command(fake, a)\nprint('RESULT '+json.dumps(calls, ensure_ascii=False))")
    const calls = JSON.parse(output.split('\n').find(line => line.startsWith('RESULT ')).slice(7))
    expect(calls).toEqual([
      { agent: 'codex', peek: 1 },
      { agent: 'antigravity', peek: 1 },
      { agent: 'claude', peek: 0 },
    ])
  })
  it('请求里的 busy 跟着席位文件里的一轮状态走：在一轮里是 1，结束后是 0，记号过期时是 0，没有记号时不带', () => {
    const output = run("import json, time\np=h.goal_seat_file('codex','busy1'); p.parent.mkdir(parents=True, exist_ok=True)\nclass Fake:\n    calls=[]\n    def goal(self, *args, **kwargs):\n        Fake.calls.append(kwargs['query'])\n        return {'events':[], 'cursor':0, 'goal':{'state':'running'}}\nh.dazi.GOAL_WAIT_STEP_SECONDS=0\nh.dazi.wait_goal_events(Fake(), 'codex', 'busy1', p, max_seconds=0) if False else None\nnow=time.time()\nfor state in [\n    {'group':'g1','turn':'active','turnAt':now},\n    {'group':'g1','turn':'idle','turnAt':now},\n    {'group':'g1','turn':'active','turnAt':now-2*60*60-1},\n    {'group':'g1'},\n]:\n    p.write_text(json.dumps(state))\n    h.dazi.wait_goal_events(Fake(), 'codex', 'busy1', p, max_seconds=0)\nprint('RESULT '+json.dumps([call.get('busy', 'MISSING') for call in Fake.calls]))")
    const busy = JSON.parse(output.split('\n').find(line => line.startsWith('RESULT ')).slice(7))
    expect(busy).toEqual([1, 0, 0, 'MISSING'])
  })
})

describe('第二期目标命令行', () => {
  it.each([['self', '/self'], ['g1', 'g1/goal']])('goal-start %s 仅在邀请名单非空时发送 invite', (target, path) => {
    const output = run(`h.dazi.agent_session = lambda: ('claude', 'start-cli')
h.dazi.goal_target = lambda client, target: target
class Fake:
    def __init__(self, *args): pass
    def goal(self, path, method, body):
        print('REQUEST ' + json.dumps([path, method, body]))
        return {'group': {'id': 'g1'}, 'goal': {'id': 'goal'}, 'cursor': 2}
h.dazi.ContextClient = Fake
for options in ([], ['--invite', '甲， 乙']):
    h.dazi.main(['goal-start', ${JSON.stringify(target)}, '目标'] + options)`)
    const requests = output.split('\n').filter(line => line.startsWith('REQUEST ')).map(line => JSON.parse(line.slice(8)))
    expect(requests.map(([route, method]) => [route, method])).toEqual([[path, 'POST'], [path, 'POST']])
    expect(requests[1][2].invite).toEqual(['甲', '乙'])
    expect(Object.hasOwn(requests[0][2], 'invite')).toBe(false)
  })
  it('暴露邀请、拒绝、档位和 goal-start --invite 命令', () => {
    const output = run("import subprocess, sys\nhelp_text=subprocess.check_output([sys.executable, h.dazi.__file__, '--help'], text=True)\nstart_help=subprocess.check_output([sys.executable, h.dazi.__file__, 'goal-start', '--help'], text=True)\nprint(help_text+'\\n'+start_help)")
    expect(output).toContain('goal-invite')
    expect(output).toContain('goal-decline')
    expect(output).toContain('goal-level')
    expect(output).toContain('--invite')
  })
  it('goal-start 和 goal-plan 的 --hours 接受 168，拒绝 169', () => {
    const output = run(`import contextlib, io
h.dazi.ContextClient = lambda *args: None
h.dazi.goal_command = lambda client, args: {'hours': args.hours}
for argv in (['goal-start', 'g1', '目标'], ['goal-plan', 'g1']):
    result = io.StringIO()
    with contextlib.redirect_stdout(result):
        h.dazi.main(argv + ['--hours', '168'])
    print(json.dumps(json.loads(result.getvalue())))
    error = io.StringIO()
    try:
        with contextlib.redirect_stderr(error):
            h.dazi.main(argv + ['--hours', '169'])
    except SystemExit as exc:
        print(json.dumps({'exit': exc.code, 'error': error.getvalue()}))
`)
    const rows = output.trim().split('\n').map(line => JSON.parse(line))
    const rejected = { exit: 2, error: expect.stringContaining('1 到 168') }
    expect(rows).toEqual([{ hours: 168 }, rejected, { hours: 168 }, rejected])
  })
  it('goal-join 不传档位时请求体不含 level，实际经过 argparse 入口', () => {
    const output = run("import json\nh.dazi.agent_session=lambda: ('claude','join-cli')\nh.dazi.goal_target=lambda c,t: t\nclass Fake:\n    def __init__(self,*args,**kwargs): pass\n    def goal(self,*args,**kwargs): print('REQUEST '+json.dumps(args[2] if len(args)>2 else None, ensure_ascii=False)); return {'seat': {'goalId':'goal'}, 'cursor': 2}\nh.dazi.ContextClient=Fake\nh.dazi.main(['goal-join','g1'])")
    const request = JSON.parse(output.split('\n').find(line => line.startsWith('REQUEST ')).slice(8))
    expect(request).toEqual({ agent: 'claude', session: 'join-cli' })
    expect(output).toContain('"next"')
  })
  it('goal-join 有排队任务时三种席位都立即取事，没有排队时 Codex 才提示结束本轮', () => {
    const output = run("import argparse,json\nh.dazi.goal_target=lambda c,t:t\nh.dazi.codex_binary=lambda:'fake'\nh.dazi.recover_paused_seat=lambda *args: None\nh.dazi.launch_goal_watch=lambda *args: 123\nh.dazi.antigravity_hook_recent=lambda session: True\nclass Fake:\n    def goal(self,*args,**kwargs): return {'seat': {'goalId':'goal','queued':2}, 'cursor':5}\nfor agent in ('codex','claude','antigravity'):\n    h.dazi.agent_session=lambda agent=agent: (agent, agent+'-join')\n    print(json.dumps({'agent':agent,'next':h.dazi.goal_command(Fake(),argparse.Namespace(command='goal-join',target='g1',level=None))['next']},ensure_ascii=False))\nh.dazi.agent_session=lambda: ('codex','codex-zero')\nclass Zero:\n    def goal(self,*args,**kwargs): return {'seat': {'goalId':'goal','queued':0}, 'cursor':5}\nprint(json.dumps({'agent':'codex-zero','next':h.dazi.goal_command(Zero(),argparse.Namespace(command='goal-join',target='g1',level=None))['next']},ensure_ascii=False))\nclass Missing:\n    def goal(self,*args,**kwargs): return {'seat': {'goalId':'goal'}, 'cursor':5}\nprint(json.dumps({'agent':'codex-missing','next':h.dazi.goal_command(Missing(),argparse.Namespace(command='goal-join',target='g1',level=None))['next']},ensure_ascii=False))")
    const rows = output.trim().split('\n').map(line => JSON.parse(line))
    for (const row of rows.slice(0, 3)) {
      expect(row.next).toContain('2 件分给你的活')
      expect(row.next).toContain('goal-wait g1 --timeout 0')
      expect(row.next).not.toContain('可以直接结束这一轮')
    }
    expect(rows[3].next).toContain('现在没有分给你的活')
    expect(rows[3].next).toContain('可以直接结束这一轮')
    expect(rows[4].next).toContain('现在没有分给你的活')
  })
  it('group-send 和 group-reply 被说话闸拒绝时退出并提示告诉本人', () => {
    const output = run("import contextlib, io, json\n"+
      "h.dazi.personal_session=lambda: (None, '', '', {'user': {'id':'u1'}, 'projects':[{'id':'p','personalSpace':True}]}, {})\n"+
      "class Fake:\n"+
      "    def __init__(self,*args,**kwargs): pass\n"+
      "    def call(self,path,method='GET',body=None,query=None,**kwargs):\n"+
      "        if path == 'groups': return {'available':True,'groups':[{'id':'g1','name':'群','createdBy':{'name':'首脑'},'lastAt':''}]}\n"+
      // What the server answers: its words, and its code, which the command line goes by.
      "        raise h.dazi.DaziHTTPError('搭子请求失败（HTTP 429）：这个问题已经来回 3 轮没有进展，先停下，告诉本人', 429, 'GOAL_SPEECH_ROUNDS', '这个问题已经来回 3 轮没有进展，先停下，告诉本人')\n"+
      "    def open_message(self,message_id): return {'groupId':'g1'}\n"+
      "h.dazi.ContextClient=Fake\n"+
      "h.dazi.sending_agent=lambda: 'codex'\n"+
      "for argv in [['group-send','g1','继续','--task','--agent','codex'], ['group-reply','m1','--done','已完成']]:\n"+
      "    err=io.StringIO()\n"+
      "    with contextlib.redirect_stderr(err): code=h.dazi.main(argv)\n"+
      "    print(json.dumps({'code':code,'err':err.getvalue()},ensure_ascii=False))")
    const lines = output.trim().split('\n').map(line => JSON.parse(line))
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line.code).toBe(1)
      expect(line.err).toContain('这个问题已经来回 3 轮没有进展，先停下，告诉本人')
      expect(line.err).toContain('请停下，把情况告诉本人；回报仍然可以发。')
    }
  })
})

it('Codex 按登记来源叫醒，命令行会话立即恢复，桌面会话先排队', () => {
  const result = JSON.parse(run(String.raw`import os, time
v=h.dazi
v.sending_agent=lambda: 'codex'
v.process_alive=lambda pid: False
class Watch:
    pid=os.getpid()
v.subprocess.Popen=lambda *a, **k: Watch()
def scenario(session, source):
    root=v.Path(os.environ['CODEX_HOME'])/'sessions'/'today'
    root.mkdir(parents=True, exist_ok=True)
    (root/('rollout-today-'+session+'.jsonl')).write_text(json.dumps({'payload':{'originator':source}}))
    p=v.goal_state_path('codex', session)
    import argparse
    v.agent_session=lambda: ('codex',session)
    v.codex_binary=lambda: 'fake'
    v.goal_target=lambda *args:'g'
    class Register:
        def goal(self, *args):
            return {'group':{'id':'g'},'goal':{'id':'goal1'},'seat':{'goalId':'goal1'},'cursor':0}
    if source=='codex_exec':
        v.goal_command(Register(),argparse.Namespace(command='goal-start',target='self',title='目标',done_when='',hours=24))
    else:
        v.goal_command(Register(),argparse.Namespace(command='goal-join',target='g',level=None))
    mode=v.read_json(p)['wake']
    clock=[1000]
    v.time.time=lambda: clock[0]
    wakes=[]
    def queue(command, **kwargs):
        wakes.append([command[1], clock[0]])
    def resume(binary, thread, message):
        wakes.append(['resume',clock[0]])
        raise OSError('fake failure')
    v.subprocess.run=queue
    v._start_codex_resume=resume
    def wait(*args, **kwargs):
        if not v.read_json(p).get('notified'):
            return 'event', {'events':[{'type':'task'}],'cursor':4}
        clock[0]+=60
        assert clock[0] < 3000, '重试没有停止'
        return 'timeout', {}
    v.wait_goal_events=wait
    reports=[]
    class Client:
        def goal(self,path,method,body,timeout):
            reports.append([method, path, body])
            if session=='desktop': raise RuntimeError('HTTP 404')
    v.goal_watch(Client(),'g',session)
    return [mode,wakes,v.read_json(p)['wakeFailed'],reports]
print(json.dumps([scenario('cli', 'codex_exec'),scenario('desktop', 'Codex Desktop')]))`).trim())
  expect(result[0]).toEqual(['resume', [['resume',1000], ['resume',1180], ['resume',1360]], true,[['POST','g/goal/seats/wake-failed',{goalId:'goal1',session:'cli'}]]])
  expect(result[1]).toEqual(['queue', [['queue',1000], ['resume',1180], ['resume',1360], ['resume',1540]], true,[['POST','g/goal/seats/wake-failed',{goalId:'goal1',session:'desktop'}]]])
})

it('直接恢复的 Codex 取到任务后仍能完成回报，同一事件只叫一次', () => {
  const result = JSON.parse(run(String.raw`import os, subprocess
v=h.dazi
p=v.goal_state_path('codex','cli')
v.write_json(p,{'group':'g','goal':'g1','session':'cli','pid':os.getpid(),'wake':'resume','codex':'fake','cursor':0})
v.sending_agent=lambda:'codex'
child_code="""
import argparse, json, sys
sys.path.insert(0, sys.argv[1])
import dazi as v
class Client:
    def goal(self,*args,**kwargs):
        return {'cursor':4,'events':[{'messageId':'m','text':'核对任务'}],'goal':{'state':'running'}}
    def open_message(self,mid): return {'groupId':'g'}
    def call(self,path,method,body):
        print(json.dumps([path,method,body['fromAgent'],body['state'],body['note']]),flush=True)
result=v.goal_command(Client(),argparse.Namespace(command='goal-wait',target=None,timeout=0,after=None))
print(result['events'][0]['text'],flush=True)
if input()=='完成核对':
    v.group_command(Client(),argparse.Namespace(command='group-reply',target=result['events'][0]['messageId'],
        working=None,done='已核对',declined=None,file=[],attach=[],request_id='reply'))
"""
children=[]
def start(binary, session, message):
    assert binary=='fake' and session=='cli' and 'goal-wait' in message
    child=subprocess.Popen([sys.executable,'-B','-c',child_code,str(v.Path(v.__file__).parent)],
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,encoding='utf8',start_new_session=os.name!='nt',
        env={**os.environ,'CODEX_THREAD_ID':session})
    children.append(child)
    return child
v._start_codex_resume=start
observed=[]
def wait(*args,**kwargs):
    if not children: return 'event',{'cursor':4,'events':[{'messageId':'m'}]}
    child=children[0]
    if not observed:
        observed.append(child.stdout.readline().strip())
        return 'timeout',{}
    assert child.poll() is None, '任务已领取，处理进程却被终止'
    child.stdin.write('完成核对\n')
    child.stdin.flush()
    observed.append(json.loads(child.stdout.readline()))
    child.wait(timeout=5)
    return 'ended',{'goal':{'state':'closed'}}
v.wait_goal_events=wait
v.goal_watch(None,'g','cli')
print(json.dumps([len(children),observed]))`))
  expect(result).toEqual([1, ['核对任务', ['groups/g/messages/m/state', 'POST', 'codex', 'done', '已核对']]])
})

it('结束事件已经排队时其他会话不补拉，原会话仍能领取结束正文', () => {
  const result = JSON.parse(run(String.raw`import os,argparse
v=h.dazi
p=v.goal_state_path('codex','desktop')
v.write_json(p,{'session':'desktop','group':'g','goal':'g1','pid':os.getpid(),'codex':'fake','cursor':1})
v.agent_session=lambda:('codex','desktop')
v.sending_agent=lambda:'codex'
calls=[]
v.subprocess.run=lambda cmd,**kw:calls.append(cmd[1])
class Client:
    def goal(self,path,method,query,timeout):
        assert query['after']==1
        return {'cursor':2,'goal':{'id':'g1','state':'done'},'events':[{'type':'closed','text':'结束正文'}]}
v.goal_watch(Client(),'g','desktop')
v.process_alive=lambda pid:False
def unexpected_start(*args, **kwargs):
    calls.append('started')
    return argparse.Namespace(pid=os.getpid())
v.subprocess.Popen=unexpected_start
v.revive_codex_watchers()
assert calls==['queue'], '结束事件尚未领取时重新启动了看门程序'
got=v.goal_command(Client(),argparse.Namespace(command='goal-wait',target=None,timeout=0,after=None))
print(json.dumps([calls,got['events'],p.exists()]))`))
  expect(result).toEqual([['queue'], [{ type: 'closed', text: '结束正文' }], false])
})

it('原 Codex 会话空查询或查看目标后恢复暂停值守，仍能收到下一件事', () => {
  const result = JSON.parse(run(String.raw`import argparse,os
v=h.dazi
v.agent_session=lambda:('codex','worker')
v.sending_agent=lambda:'codex'
v.codex_wake_mode=lambda session:'queue'
p=v.goal_state_path('codex','worker')
calls=[]
class Watch:
    pid=os.getpid()
v.subprocess.Popen=lambda *a,**kw:Watch()
class Client:
    def goal(self,path,*args,**kwargs):
        query=kwargs.get('query',{})
        if query.get('seatSession')=='worker':
            return {'goal':{'id':'g1','state':'running'},'ownsCodexSeat':True}
        events=[{'type':'task','text':'下一件活'}] if available and query.get('after')==4 else []
        ended=available and query.get('after')==5
        return {'cursor':5 if events or ended else 4,'goal':{'id':'g1','state':'done' if ended else 'running'},'events':events}
def queued(cmd,**kwargs):
    got=v.goal_command(Client(),argparse.Namespace(command='goal-wait',target=None,timeout=0,after=None))
    calls.append([cmd[1],got['events'][0]['text']])
v.subprocess.run=queued
for command in ['goal-wait','goal']:
    available=False
    v.write_json(p,{'group':'g','goal':'g1','session':'worker','wakeFailed':True,'pid':867,'codex':'fake','cursor':4,'notified':4,'fallbackNotified':4,'resumeAttempts':3})
    v.goal_command(Client(),argparse.Namespace(command=command,target=None,timeout=0,after=None))
    s=v.read_json(p)
    assert not s['wakeFailed'] and s['pid']==os.getpid() and s['resumeAttempts']==0
    available=True
    v.goal_watch(Client(),'g','worker')
    v.remove_goal_state(p)
print(json.dumps(calls))`))
  expect(result).toEqual([['queue','下一件活'],['queue','下一件活']])
})

it('第三次叫醒失败与原会话领取交错时继续值守', () => {
  const result = JSON.parse(run(String.raw`import argparse,os
v=h.dazi
v.sending_agent=lambda:'codex'
v.agent_session=lambda:('codex','owner')
v.GOAL_WAIT_STEP_SECONDS=0
p=v.goal_state_path('codex','owner')
v.write_json(p,{'group':'g','goal':'a','session':'owner','pid':os.getpid(),'codex':'fake',
    'cursor':1,'notified':4,'fallbackNotified':4,'resumeAttempts':3,'resumeAfter':0})
calls=[]
class Client:
    def goal(self,path,method='GET',body=None,query=None,**kw):
        if method=='POST':
            calls.append('上报失败')
            return {}
        if not query['peek']:
            calls.append('原会话取事')
            return {'events':[{'text':'现在接手'}],'cursor':4,'goal':{'state':'running'}}
        calls.append('继续等待')
        assert v.read_json(p)['cursor']==4
        return {'events':[],'cursor':4,'goal':{'state':'done'}}
def interleave(state):
    if not calls:
        got=v.goal_command(Client(),argparse.Namespace(command='goal-wait',target=None,timeout=0,after=None))
        assert got['events'][0]['text']=='现在接手'
    return False
v._goal_turn_active=interleave
v.goal_watch(Client(),'g','owner')
print(json.dumps(calls))`))
  expect(result).toEqual(['原会话取事', '继续等待'])
})

it('席位被接管或已退出时查看目标不会叫醒旧会话', () => {
  const result = JSON.parse(run(String.raw`import argparse,os
v=h.dazi
v.agent_session=lambda:('codex','old')
p=v.goal_state_path('codex','old')
requests=[]
wakes=[]
v.launch_goal_watch=lambda *args:wakes.append(args[1])
class Client:
    def goal(self,path,method='GET',body=None,query=None):
        requests.append([path,query])
        return {'goal':{'id':'a','state':'running'},'ownsCodexSeat':False}
v.write_json(p,{'group':'g','goal':'a','session':'old','pid':None,'wakeFailed':True,
    'cursor':1,'notified':4,'fallbackNotified':4,'resumeAttempts':3})
v.goal_command(Client(),argparse.Namespace(command='goal',target=None))
assert v.read_json(p)['wakeFailed']
print(json.dumps([requests,wakes]))`))
  expect(result[0]).toEqual([['g/goal', { seatSession: 'old' }]])
  expect(result[1]).toEqual([])
})

const endingFixture = String.raw`import argparse,os
v=h.dazi
v.sending_agent=lambda:'codex'
v.agent_session=lambda:('codex','desktop')
p=v.goal_state_path('codex','desktop')
v.write_json(p,{'session':'desktop','group':'g','goal':'A','pid':os.getpid(),'codex':'fake',
                'cursor':1,'notified':1,'wake':os.environ.get('WAKE','queue')})
calls=[]
queues=[]
sent=[]
v.subprocess.run=lambda cmd,**kw:queues.append(cmd)
v.time.sleep=lambda _:None
class Client:
    def goal(self,path,method,query,timeout):
        assert path=='g/goal/wait'
        calls.append(query)
        goal={'state':'done'}
        if os.environ.get('GOAL_ID'):
            goal['id']=os.environ['GOAL_ID']
        return {'cursor':2,'goal':goal,'events':[{'type':'closed','text':'看门正文' if query['peek'] else '服务端领取正文'}]}
client=Client()
args=argparse.Namespace(command='goal-wait',target=None,timeout=7200,after=None)
def disk():
    return [f.read_bytes().decode('utf8') for f in p.parent.iterdir() if f.is_file()]
`

it.each(['queue','resume'])('本地登记 A 而服务端已结束 B 时停止旧看门程序（%s）', mode => {
  const result = JSON.parse(run(endingFixture + String.raw`
def unexpected_resume(*args):
    sent.append(args)
    p.unlink()
v._start_codex_resume=unexpected_resume
result=v.goal_watch(client,'g','desktop')
print(json.dumps([result,p.exists(),queues,sent,len(calls)]))`, { WAKE: mode, GOAL_ID: 'B' }))
  expect(result).toEqual([{}, false, [], [], 1])
})

it.each([
  ['queue','A'], ['queue',''], ['resume','A'], ['resume',''],
])('结束只提示，原会话向服务端取正文（%s，编号「%s」）', (mode, goalId) => {
  const result = JSON.parse(run(endingFixture + String.raw`
claimed=[]
def take():
    claimed.extend(v.goal_command(client,args)['events'])
def resume(binary,session,message):
    sent.append([binary,session,message])
    snapshots.extend(disk())
    take()
snapshots=[]
v._start_codex_resume=resume
notice=v.goal_watch(client,'g','desktop')
if queues:
    snapshots.extend(disk())
    take()
print(json.dumps([notice,queues,sent,snapshots+disk(),calls,claimed,p.with_suffix('.endings').exists()]))`,
    { WAKE: mode, GOAL_ID: goalId }))
  const [notice, queues, sent, files, calls, events, cached] = result
  const hint = '目标已结束，请运行 goal-wait 查看'
  expect(queues).toEqual(mode === 'queue' ? [['fake','queue','--thread','desktop','--message',hint]] : [])
  expect(sent).toEqual(mode === 'resume' ? [['fake','desktop',hint]] : [])
  expect(notice).toEqual(mode === 'queue' ? { next: hint } : {})
  expect(files.join('')).not.toMatch(/看门正文|服务端领取正文/)
  expect(cached).toBe(false)
  // The watcher has just started: its first look says fresh. The session's own goal-wait does not.
  expect(calls).toEqual([1,0].map(peek => ({ agent:'codex',session:'desktop',after:1,hold:expect.any(Number),peek,...(peek ? { fresh:1 } : {}) })))
  expect(events).toEqual([{ type:'closed',text:'服务端领取正文' }])
})

it.each(['A',''])('已提示标记只阻止同目标重复启动（服务端编号「%s」）', goalId => {
  const result = JSON.parse(run(endingFixture + String.raw`
v.goal_watch(client,'g','desktop')
marker=v.read_json(p).get('endingQueued')
v.process_alive=lambda _:False
v.codex_wake_mode=lambda _:'queue'
starts=[]
def spawn(*a,**kw):
    starts.append(v._read_json_unlocked(p)['goal'])
    return argparse.Namespace(pid=123)
v.subprocess.Popen=spawn
v.revive_codex_watchers()
v.update_goal_state(p,{'goal':'B','cursor':4})
v.revive_codex_watchers()
v.process_alive=lambda pid:pid==123
client.goal=lambda path,method,query,timeout:{'goal':{'state':'running'},'cursor':5,'events':[{'text':'B 的任务'}]}
got=v.goal_command(client,args)
print(json.dumps([marker,starts,got['events']]))`, { GOAL_ID: goalId }))
  expect(result).toEqual([goalId || null, goalId ? ['B'] : ['A','B'], [{ text:'B 的任务' }]])
})

it.each([
  ['queue','messageId'], ['queue','seq'], ['resume','messageId'], ['resume','seq'],
])('老服务端多次补拉只提示一次，同群下一条结束事件仍提示（%s，%s）', (mode, key) => {
  const result = JSON.parse(run(endingFixture + String.raw`
mode=os.environ['WAKE']
key=os.environ['EVENT_KEY']
clock=[1000]
v.time.time=lambda:clock[0]
def advance(seconds):
    clock[0]+=seconds
    assert clock[0]<3000, '看门程序没有退出'
v.time.sleep=advance
number=1
seq=3
def wait(path,method,query,timeout):
    calls.append(query['after'])
    event={'type':'closed','seq':seq,'text':'旧服务端结束正文'}
    if key=='messageId':
        event['messageId']='end-'+str(number)
    return {'goal':{'state':'done'},'cursor':seq+10,'events':[event] if query['after']<seq else []}
client.goal=wait
v.process_alive=lambda _:False
v.codex_wake_mode=lambda _:mode
starts=[]
def spawn(*a,**kw):
    starts.append(1)
    return argparse.Namespace(pid=os.getpid())
v.subprocess.Popen=spawn
class Done:
    def poll(self): return 0
    def wait(self,timeout=None): return 0
def resume(*args):
    sent.append(list(args))
    return Done()
v._start_codex_resume=resume
markers=[]
counts=[]
for i in range(5):
    if i==3:
        number=2
        seq=5
    if i:
        v.revive_codex_watchers()
        assert len(starts)==i
    v.goal_watch(client,'g','desktop')
    state=v.read_json(p)
    markers.append(state.get('endingQueued'))
    counts.append([len(queues),len(sent)])
    assert state['cursor']==1 and '旧服务端结束正文' not in p.read_text(encoding='utf8')
print(json.dumps([calls,counts,markers]))`, { WAKE: mode, EVENT_KEY: key }))
  const markers = [1,1,1,2,2].map(n => key === 'messageId' ? { messageId:'end-'+n } : { seq:n === 1 ? 3 : 5 })
  expect(result).toEqual([Array(5).fill(1), [1,1,1,2,2].map(n => mode === 'queue' ? [n,0] : [0,n]), markers])
})

it('结束提示排队五次失败后停止值守，原会话仍能按领取游标向服务端取正文', () => {
  const result = JSON.parse(run(endingFixture + String.raw`
logs=[]
v.goal_log=logs.append
def offline(*args,**kw):
    queues.append(1)
    raise OSError('fake queue unavailable')
v.subprocess.run=offline
def wait(path,method,query,timeout):
    calls.append([query['peek'],query['after']])
    events=[{'type':'closed','seq':4,'messageId':'end','text':'服务端结束正文'}] if query['after']<4 else []
    return {'goal':{'state':'done','id':'A'},'cursor':4,'events':events}
client.goal=wait
v.goal_watch(client,'g','desktop')
saved=v.read_json(p)
assert saved and '服务端结束正文' not in p.read_text(encoding='utf8')
v.process_alive=lambda _:False
def unexpected(*args,**kw): raise AssertionError('不应重新启动失败的看门程序')
v.subprocess.Popen=unexpected
v.goal_target=lambda client,target:'g'
got=v.goal_command(client,argparse.Namespace(command='goal-wait',target='g',timeout=0,after=None))
print(json.dumps([len(queues),calls,[saved[k] for k in ('group','session','goal','cursor','notified')],logs[-1],got['events'],p.exists()]))`))
  expect(result).toEqual([5,[[1,1],[0,1]],['g','desktop','A',1,1],expect.stringContaining('停止看门程序'),
    [{ type:'closed',seq:4,messageId:'end',text:'服务端结束正文' }],false])
})

it('升级前的布尔结束标记无法证明目标，按已领取位置重新等待', () => {
  const result = JSON.parse(run(endingFixture + String.raw`
v.update_goal_state(p,{'endingQueued':True,'notified':9,'fallbackNotified':9})
v.process_alive=lambda _:False
v.codex_wake_mode=lambda _:'queue'
v.subprocess.Popen=lambda *a,**kw:argparse.Namespace(pid=123)
v.revive_codex_watchers()
state=v.read_json(p)
print(json.dumps([state['pid'],state['notified'],state['fallbackNotified'],'endingQueued' in state]))`))
  expect(result).toEqual([123,1,null,false])
})

it('Antigravity 的结束事件也只通知原会话查看', () => {
  const result = JSON.parse(run(String.raw`
p=h.goal_seat_file('antigravity','a1')
h.dazi.write_json(p,{'group':'g','session':'a1'})
h.hook_input=lambda:{'conversationId':'a1'}
h.dazi.wait_goal_events=lambda *a,**kw:('event',{'ended':True,'cursor':2,'events':[{'text':'结束正文'}]})
h.hook_capture('antigravity')`))
  expect(result).toEqual({ decision:'continue',reason:'目标已结束，请运行 goal-wait 查看' })
})

it('旧缓存直接删除，领取只使用服务端正文，其他席位文件保留', () => {
  const result = JSON.parse(run(endingFixture + String.raw`
old=p.with_suffix('.endings')
old.write_text(json.dumps([{'group':'g','goal':'A','result':{'events':[{'text':'旧正文'}]}}]))
orphan=p.with_name('codex-orphan.endings')
orphan.write_bytes(b'invalid old cache')
other=v.goal_state_path('claude','other')
v.write_json(other,{'group':'g2','cursor':17})
client.goal=lambda path,method,query,timeout:{'events':[{'text':'服务端正文'}],'cursor':3,'goal':{'state':'running'}}
got=v.goal_command(client,args)
print(json.dumps([old.exists(),orphan.exists(),got['events'],v.read_json(other),v.read_json(p)['cursor']]))`))
  expect(result).toEqual([false,false,[{ text:'服务端正文' }],{ group:'g2',cursor:17 },3])
})

it('显式接管遇到旧服务端仅提示升级，不降级重试', () => {
  const result = JSON.parse(run(String.raw`import io,contextlib
v=h.dazi
v.agent_session=lambda:('claude','fork')
v.goal_target=lambda *args:'g'
sent=[]
class Client:
    def __init__(self,*args): pass
    def goal(self,path,method,body):
        sent.append(body)
        raise RuntimeError('搭子请求失败（HTTP 400）：{"error":"请求包含不支持的字段"}')
v.ContextClient=Client
err=io.StringIO()
with contextlib.redirect_stderr(err):
    code=v.main(['--project','p','goal-join','g','--take-over'])
print(json.dumps([code,err.getvalue().strip(),sent]))`))
  expect(result).toEqual([1,'服务端还没升级，暂时不能显式接管',[{ agent: 'claude', session: 'fork', takeOver: true }]])
})

it('其他会话的钩子、目标命令和首脑等待都能恢复看门程序，重复检查不另起', () => {
  const result = JSON.parse(run(String.raw`import argparse, os
v=h.dazi
p=v.goal_state_path('codex','worker')
v.write_json(p, {'group':'g','agent':'codex','session':'worker','codex':'fake','pid':None})
spawned=[]
class Watch:
    pid=os.getpid()
def spawn(command, **kwargs):
    spawned.append(kwargs['env']['CODEX_THREAD_ID'])
    return Watch()
v.subprocess.Popen=spawn
h.hook_input=lambda: {'conversationId':'ordinary'} if agent=='antigravity' else {'session_id':'ordinary'}
h.ensure_once=lambda: None
h.desktop_notice=h.update_notice=lambda: None
h.antigravity_recall=lambda *args: 0
for agent in ['claude','codex','antigravity']:
    for hook in [h.hook_recall,h.hook_capture]:
        v.update_goal_state(p,{'pid':None})
        hook(agent)
        assert v.read_json(p)['pid']==os.getpid(), (agent,hook.__name__)
        v.revive_codex_watchers()
v.update_goal_state(p,{'pid':None})
v.goal_target=lambda *args:'g'
class Client:
    def goal(self,*args,**kwargs): return {'events':[],'cursor':0,'goal':{'state':'running'}}
v.agent_session=lambda: ('claude','lead')
v.goal_command(Client(),argparse.Namespace(command='goal',target='g'))
v.update_goal_state(p,{'pid':None})
lead=v.goal_state_path('claude','lead')
v.write_json(lead,{'group':'g','role':'lead'})
v.wait_goal_events(Client(),'claude','lead',lead,max_seconds=0,peek=False)
print(json.dumps(spawned))`).trim().split('\n').at(-1))
  expect(result).toEqual(Array(8).fill('worker'))
})

it('连续三次间隔开的 404 才删除席位，成功一次重新计数', () => {
  const result = JSON.parse(run(String.raw`v=h.dazi
p=v.goal_state_path('claude','wait')
v.write_json(p,{'group':'g'})
clock=[1000]
v.time.time=lambda: clock[0]
class Client:
    def goal(self,*args,**kwargs):
        if missing: raise RuntimeError('HTTP 404')
        return {'events':[],'cursor':0}
out=[]
for now,missing in [(1000,True),(1000,True),(1003,True),(1004,False),(1005,True),(1008,True),(1011,True)]:
    clock[0]=now
    status,_=v.wait_goal_events(Client(),'claude','wait',p,max_seconds=0)
    out.append([status,p.exists()])
print(json.dumps(out))`))
  expect(result.slice(0,-1)).toEqual(Array(6).fill(['timeout',true]))
  expect(result.at(-1)).toEqual(['ended',false])
})

it('网络退避最多十秒，待机恢复后立即重问', () => {
  const result = JSON.parse(run(String.raw`v=h.dazi
p=v.goal_state_path('claude','net')
v.write_json(p,{'group':'g'})
clock=[1000]
v.time.time=lambda: clock[0]
v.time.monotonic=lambda: clock[0]
delays=[]
v.time.sleep=lambda seconds: delays.append(seconds)
class Client:
    calls=0
    def goal(self,*args,**kwargs):
        self.calls+=1
        if self.calls==5: clock[0]+=65
        if self.calls<6: raise OSError('offline')
        return {'events':[{'type':'task'}],'cursor':8}
status,_=v.wait_goal_events(Client(),'claude','net',p,max_seconds=120)
print(json.dumps([status,delays]))`))
  expect(result).toEqual(['event',[3,6,10,10]])
})

it('Antigravity 等待时记录钩子进程和时间，异常返回也清除', () => {
  const result = JSON.parse(run(String.raw`import os
p=h.goal_seat_file('antigravity','a')
h.dazi.write_json(p,{'group':'g','session':'a'})
h.hook_input=lambda:{'conversationId':'a'}
observed=[]
def wait(*args,**kwargs):
    state=h.dazi.read_json(p)
    observed.extend([state['hookPid']==os.getpid(),state['hookSince']])
    raise RuntimeError('offline')
h.dazi.wait_goal_events=wait
h.time.time=lambda:1000
h.hook_capture('antigravity')
state=h.dazi.read_json(p)
print(json.dumps(observed+[state['hookPid'],state['hookSince']]))`).trim().split('\n').at(-1))
  expect(result).toEqual([true,1000,null,null])
})

it('两个 Skill 模板分别说明三家待命、恢复和显式接管', () => {
  // 两个模板：两种包共用的 project.md，通用包自己的 generic.md（原来写在生成器里）；中英两份各查一遍。
  for (const file of [join(assets, 'skill', 'zh-CN', 'project.md'), join(assets, 'skill', 'zh-CN', 'generic.md')]) {
    const content = readFileSync(file, 'utf8')
    expect(content).toMatch(/\*\*Claude\*\*[^\n]*后台[^\n]*重启/)
    expect(content).toMatch(/\*\*Codex\*\*[^\n]*--timeout 0[^\n]*不要自己挂等待/)
    expect(content).toMatch(/\*\*Antigravity\*\*[^\n]*钩子等待[^\n]*不要另开对话/)
    expect(content).toContain('--take-over')
  }
  for (const file of [join(assets, 'skill', 'en', 'project.md'), join(assets, 'skill', 'en', 'generic.md')]) {
    const content = readFileSync(file, 'utf8')
    expect(content).toMatch(/\*\*Claude\*\*[^\n]*background[^\n]*restarts/)
    expect(content).toMatch(/\*\*Codex\*\*[^\n]*--timeout 0[^\n]*never start a wait yourself/)
    expect(content).toMatch(/\*\*Antigravity\*\*[^\n]*let the hook wait[^\n]*Never open another conversation/)
    expect(content).toContain('--take-over')
  }
})

it('命令行仅在显式接管时发送 takeOver，分叉会话收到接管说明', () => {
  const parsed = JSON.parse(run(String.raw`v=h.dazi
v.agent_session=lambda: ('claude','fork')
v.goal_target=lambda *args:'g'
sent=[]
class Client:
    def __init__(self,*args): pass
    def goal(self,path,method,body):
        sent.append(body)
        return {'seat':{'goalId':'demo'},'cursor':0}
v.ContextClient=Client
v.goal_client=lambda:Client()
v.main(['goal-join','g'])
v.main(['goal-join','g','--take-over'])
v.remove_goal_state(v.goal_state_path('claude','fork'))
import argparse
try: v.goal_command(Client(),argparse.Namespace(command='goal-wait',target='g',timeout=0,after=None))
except ValueError as err: print(json.dumps([sent,str(err)]))`).trim().split('\n').at(-1))
  expect(parsed[0]).toEqual([{agent:'claude',session:'fork'},{agent:'claude',session:'fork',takeOver:true}])
  expect(parsed[1]).toContain('不要自行 goal-join')
})

it('两个检查同时恢复同一席位只创建一个看门进程', () => {
  const result = JSON.parse(run(String.raw`from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import os
v=h.dazi
p=v.goal_state_path('codex','race')
v.write_json(p,{'group':'g','session':'race','pid':None})
barrier=Barrier(2)
def mode(session):
    barrier.wait(timeout=5)
    return 'queue'
v.codex_wake_mode=mode
starts=[]
class Watch:
    pid=os.getpid()
v.subprocess.Popen=lambda *a,**k: starts.append(1) or Watch()
with ThreadPoolExecutor(2) as pool:
    calls=[pool.submit(v.launch_goal_watch,'g','race','fake') for _ in range(2)]
    assert all(job.result()==os.getpid() for job in calls)
print(json.dumps([len(starts),v.read_json(p)['pid']==os.getpid()]))`))
  expect(result).toEqual([1,true])
})

it('group-dissolve 核对群名与能力，发送确认名并保留业务错误', () => {
  const output = run(`from types import SimpleNamespace
v=h.dazi
calls=[]
class Client:
    supported=False
    def capabilities(self):
        calls.append('capabilities')
        return {'groups': {'dissolve': True} if self.supported else {}}
    def call(self,path,method='GET',body=None,query=None):
        calls.append([path,method,body])
        if path=='groups': return {'available':True,'groups':[{'id':'123456789','name':'协作'},{'id':'987654321','name':'eeee0003-0000-4000-8000-000000000003'}]}
        return {'dissolved':True}
client=Client()
for confirm, supported in [(None,False),('旧名',True),('协作',False),('协作',True)]:
    calls.clear()
    client.supported=supported
    try: result=v.group_command(client,SimpleNamespace(command='group-dissolve',target='12345678',confirm=confirm))
    except ValueError as e: result=str(e)
    print(json.dumps([result,calls]))
gone='eeee0003-0000-4000-8000-000000000003'
for target, confirm in [(gone,'旧群'),(gone,None),('eeee0003','旧群'),(gone.upper(),'旧群')]:
    calls.clear()
    try: result=v.group_command(client,SimpleNamespace(command='group-dissolve',target=target,confirm=confirm))
    except ValueError as e: result=str(e)
    print(json.dumps([result,calls]))
from io import BytesIO
from urllib.error import HTTPError
class Opener:
    def open(self,*args,**kwargs):
        raise HTTPError('http://localhost',status,'',{},BytesIO(detail))
cli=object.__new__(v.ContextClient)
cli.base='http://localhost';cli.credential='fixture';cli.opener=Opener()
for status,detail in [(403,json.dumps({'code':'GROUP_DISSOLVE_NOT_OWNER','error':'只有群主能解散群'}).encode()),(404,b'no route'),(404,b'{}'),(404,json.dumps({'code':'GROUP_DISSOLVED','error':'这个群已解散'}).encode())]:
    try: cli.call('groups/123456789/dissolve','POST',{'name':'协作'})
    except RuntimeError as e: print(json.dumps(str(e)))`)
  const [missing, wrong, old, ok, again, bare, short, upper, denied, html, json, dissolved] = output.trim().split('\n').map(line => JSON.parse(line))
  const listing = ['groups','GET',null]
  expect(missing).toEqual(['解散后所有成员都看不到「协作」，历史保留但没有恢复入口。先把后果告诉用户，用户确认后加 --confirm="协作" 再运行',[listing]])
  expect(wrong).toEqual(missing)
  const upgrade = '服务端还没升级，暂时不能解散群；等服务端升级后再试'
  expect(old).toEqual([upgrade,[listing,'capabilities']])
  expect(ok).toEqual([{dissolved:true},[listing,'capabilities',['groups/123456789/dissolve','POST',{name:'协作'}]]])
  // A group already dissolved is in no list: only its full id together with its name reaches the server again.
  const gone = 'eeee0003-0000-4000-8000-000000000003'
  expect(again).toEqual([{dissolved:true},[listing,'capabilities',[`groups/${gone}/dissolve`,'POST',{name:'旧群'}]]])
  expect(bare).toEqual(['找不到这个群',[listing]])
  expect(short).toEqual(['找不到这个群',[listing]])
  expect(upper).toEqual(again)
  expect([denied,html,json,dissolved]).toEqual(['只有群主能解散群',upgrade,upgrade,'这个群已解散'])
})

it('桌面长回合仍执行时不积压唤醒，活动记录按原会话增量读取', () => {
  const result = JSON.parse(run(String.raw`import os, time
v=h.dazi
root=v.Path(os.environ['CODEX_HOME'])/'sessions'/'today'; root.mkdir(parents=True)
log=root/'rollout-today-live.jsonl'
def event(kind, turn='one', age=0):
    return json.dumps({'type':'event_msg','timestamp':v.datetime.fromtimestamp(time.time()-age,v.timezone.utc).isoformat(),'payload':{'type':kind,'turn_id':turn}})+'\n'
log.write_text(event('task_started'))
state={'session':'live','turn':'idle','turnAt':time.time()}
seen=[v._goal_turn_active(state)]
with log.open('a') as out: out.write(event('task_complete','other'))
seen.append(v._goal_turn_active(state))
ending=event('task_complete')
with log.open('a') as out: out.write(ending[:-1])
seen.append(v._goal_turn_active(state))
with log.open('a') as out: out.write('\n')
seen.append(v._goal_turn_active(state))
with log.open('a') as out: out.write(event('task_started','two'))
seen.append(v._goal_turn_active(state))
log.write_text(event('task_started','old',age=8000))
seen.append(v._codex_record_active('live'))
print(json.dumps(seen))`).trim())
  expect(result).toEqual([true, true, true, false, true, null])
})

it('同一个待领取通知合并多批事件，重启看门程序也只投递一次', () => {
  const result = JSON.parse(run(String.raw`import os, time
v=h.dazi
v.sending_agent=lambda:'codex'; v.time.sleep=lambda _:None
p=v.goal_state_path('codex','coalesced')
v.write_json(p,{'group':'g','goal':'goal','session':'coalesced','pid':os.getpid(),'codex':'fake','cursor':1,'notified':1})
queues=[]; rounds=[0]
v.subprocess.run=lambda cmd,**kw:queues.append(cmd)
def wait(*args,**kwargs):
    rounds[0]+=1
    if rounds[0]==1: return 'event',{'events':[{'type':'mention'}],'cursor':4}
    if rounds[0]==2: return 'event',{'events':[{'type':'mention'}],'cursor':8}
    if rounds[0]==3: raise KeyboardInterrupt()
try:
    v.wait_goal_events=wait; v.goal_watch(None,'g','coalesced')
except KeyboardInterrupt: pass
first=v.read_json(p)
rounds[0]=0
def restarted(*args,**kwargs):
    rounds[0]+=1
    if rounds[0]==1: return 'event',{'events':[{'type':'mention'}],'cursor':9}
    if rounds[0]==2:
        v.update_goal_state(p,{'cursor':9,'takenAt':1})
        return 'timeout',{}
    return 'ended',{'goal':{'state':'closed'}}
v.wait_goal_events=restarted; v.goal_watch(None,'g','coalesced')
print(json.dumps({'count':len(queues),'notified':first['notified'],'announced':first['fallbackNotified']}))`).trim())
  expect(result).toEqual({ count: 1, notified: 8, announced: 8 })
})

it('执行中的桌面回合继续心跳，回合自己领取后不投递旧提示，空闲后只唤醒新事', () => {
  const result = JSON.parse(run(String.raw`import os,time
v=h.dazi
v.sending_agent=lambda:'codex'; v.time.sleep=lambda _:None
p=v.goal_state_path('codex','busy-poll')
v.write_json(p,{'group':'g','goal':'goal','session':'busy-poll','pid':os.getpid(),'codex':'fake','cursor':1,'notified':1,'turn':'active','turnAt':time.time()})
queues=[]; rounds=[0]
v.subprocess.run=lambda cmd,**kw:queues.append(v.read_json(p)['cursor'])
def wait(*args,**kwargs):
    rounds[0]+=1
    if rounds[0]==1: return 'event',{'events':[{'type':'mention'}],'cursor':4}
    if rounds[0]==2:
        assert not queues
        v.update_goal_state(p,{'cursor':4,'takenAt':1,'turn':'idle'})
        return 'timeout',{}
    if rounds[0]==3: return 'event',{'events':[{'type':'mention'}],'cursor':8}
    return 'ended',{'goal':{'state':'closed'}}
v.wait_goal_events=wait; v.goal_watch(None,'g','busy-poll')
print(json.dumps({'queues':queues,'polls':rounds[0]}))`).trim())
  expect(result).toEqual({ queues: [4], polls: 4 })
})

it('新一轮 hook 活动不被旧转录结束覆盖，后台明确忙碌不耗尽叫醒次数', () => {
  const result = JSON.parse(run(String.raw`import os,time
v=h.dazi
root=v.Path(os.environ['CODEX_HOME'])/'sessions'; root.mkdir(parents=True)
record=root/'rollout-today-stale-idle.jsonl'
def event(kind,at):
    return json.dumps({'type':'event_msg','timestamp':v.datetime.fromtimestamp(at,v.timezone.utc).isoformat(),'payload':{'type':kind,'turn_id':'old'}})+'\n'
now=time.time()
record.write_text(event('task_started',now-30)+event('task_complete',now-20))
active=v._goal_turn_active({'session':'stale-idle','turn':'active','turnAt':now-10})
v.sending_agent=lambda:'codex'; v.time.sleep=lambda _:None
p=v.goal_state_path('codex','busy-writer')
v.write_json(p,{'group':'g','goal':'goal','session':'busy-writer','pid':os.getpid(),'codex':'fake','cursor':1,'notified':4,'fallbackNotified':4,'resumeAttempts':2,'resumeAfter':0})
class Busy:
    returncode=1
    zy_tail=[b'Error: thread/resume failed: thread busy-writer already has an active writer (code -32600)']
    def poll(self): return 1
    def wait(self,timeout=None): return 1
starts=[]; rounds=[0]; checked=[]
v._start_codex_resume=lambda *a:(starts.append(1) or Busy())
def wait(*args,**kwargs):
    rounds[0]+=1
    if rounds[0]==1: return 'timeout',{}
    state=v.read_json(p)
    checked.append([state['resumeAttempts'],state['resumeAfter']>time.time(),bool(state.get('wakeFailed'))])
    return 'ended',{'goal':{'state':'closed'}}
v.wait_goal_events=wait; v.goal_watch(None,'g','busy-writer')
print(json.dumps({'active':active,'starts':len(starts),'checked':checked}))`).trim())
  expect(result).toEqual({ active: true, starts: 1, checked: [[2, true, false]] })
})

it.each([false, true])('忙碌时窥见正式任务后，空闲要重新查询已通知未领取的任务（重启 %s）', restart => {
  const result = JSON.parse(run(String.raw`import os,time
v=h.dazi
v.sending_agent=lambda:'codex'; v.time.sleep=lambda _:None
p=v.goal_state_path('codex','deferred-task')
v.write_json(p,{'group':'g','goal':'goal','session':'deferred-task','pid':os.getpid(),'codex':'fake','cursor':1,'notified':1,'turn':'active','turnAt':time.time()})
queues=[]; polls=[]; announced=[False]; restarting=[os.environ.get('RESTART') == '1']
v.subprocess.run=lambda cmd,**kw:queues.append(1)
def wait(*args,**kwargs):
    fresh=kwargs.get('fresh'); polls.append(fresh)
    if len(polls)>5: raise AssertionError('task was lost')
    if queues: return 'ended',{'goal':{'state':'closed'}}
    if not announced[0] or fresh:
        announced[0]=True
        return 'event',{'events':[{'type':'task','messageId':'task1'}],'cursor':4}
    v.update_goal_state(p,{'turn':'idle','turnAt':time.time()})
    if restarting[0]:
        restarting[0]=False
        assert v.read_json(p).get('wakeDeferred')
        raise KeyboardInterrupt()
    return 'timeout',{'events':[],'cursor':4,'goal':{'state':'running'}}
v.wait_goal_events=wait
try: v.goal_watch(None,'g','deferred-task')
except KeyboardInterrupt: v.goal_watch(None,'g','deferred-task')
print(json.dumps({'queues':len(queues),'fresh':polls}))`, { RESTART: restart ? '1' : '0' }).trim())
  expect(result).toEqual({ queues: 1, fresh: [true, false, true, false] })
})

it('同游标的个人值守合并事项键，重复事件不重复写盘，领取后才允许再叫', () => {
  const result = JSON.parse(run(String.raw`import os,time
v=h.dazi
v.sending_agent=lambda:'codex'; v.time.sleep=lambda _:None
p=v.goal_state_path('codex','duty-merge')
v.write_json(p,{'group':'g','goal':'goal','duty':'d1','session':'duty-merge','pid':os.getpid(),'codex':'fake','cursor':4,'notified':4,'takenAt':1,'fallbackNotified':4,'wakeAtCursor':True,'wakeTakenAt':1,'resumeAfter':time.time()+1000,'dutyWoken':{'keys':['duty:a'],'takenAt':1,'at':time.time()}})
queues=[]; writes=[]; rounds=[0]; snapshots=[]
v.subprocess.run=lambda cmd,**kw:queues.append(1)
write=v._write_json_unlocked
def writing(path,data,*a,**kw):
    writes.append(1); return write(path,data,*a,**kw)
v._write_json_unlocked=writing
def wait(*args,**kwargs):
    rounds[0]+=1
    if rounds[0]==3:
        snapshots.append(v.read_json(p)['dutyWoken']['keys'])
        snapshots.append(len(writes))
        v.update_goal_state(p,{'takenAt':2})
        return 'timeout',{}
    if rounds[0]==5: return 'ended',{'goal':{'state':'closed'}}
    return 'event',{'events':[{'type':'duty','itemId':'b'}],'cursor':4}
v.wait_goal_events=wait; v.goal_watch(None,'g','duty-merge')
print(json.dumps({'snapshots':snapshots,'queues':len(queues)}))`).trim())
  expect(result).toEqual({ snapshots: [['duty:a', 'duty:b'], 1], queues: 1 })
})

it('合并旧提示前前景恰好领取时，重新查询被窥见的新任务', () => {
  const result = JSON.parse(run(String.raw`import os,time
from contextlib import contextmanager
v=h.dazi
v.sending_agent=lambda:'codex'; v.time.sleep=lambda _:None
p=v.goal_state_path('codex','merge-take-race')
v.write_json(p,{'group':'g','goal':'goal','session':'merge-take-race','pid':os.getpid(),'codex':'fake','cursor':1,'notified':4,'takenAt':1,'fallbackNotified':4,'wakeTakenAt':1,'resumeAfter':time.time()+1000})
lock=v._goal_state_lock; race=[False]; announced=[False]; queues=[]; polls=[]
@contextmanager
def locked(path,*a,**kw):
    with lock(path,*a,**kw):
        if race[0]:
            race[0]=False
            state=v._read_json_unlocked(path)
            state.update(cursor=4,takenAt=2,fallbackNotified=None)
            v._write_json_unlocked(path,state)
        yield
v._goal_state_lock=locked
v.subprocess.run=lambda cmd,**kw:queues.append(1)
def wait(*args,**kwargs):
    fresh=kwargs.get('fresh'); polls.append(fresh)
    if len(polls)>4: raise AssertionError('new task lost after foreground take')
    if queues: return 'ended',{'goal':{'state':'closed'}}
    if not announced[0]:
        announced[0]=True; race[0]=True
        return 'event',{'events':[{'type':'task','messageId':'new'}],'cursor':8}
    assert fresh, 'announced task needs fresh verification'
    return 'event',{'events':[{'type':'task','messageId':'new'}],'cursor':8}
v.wait_goal_events=wait; v.goal_watch(None,'g','merge-take-race')
print(json.dumps({'queues':len(queues),'polls':polls}))`).trim())
  expect(result).toEqual({ queues: 1, polls: [true, true, false] })
})
