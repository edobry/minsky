"""A scripted stand-in for the model behind the real Codex program: no sign-in, no usage, no connection beyond
this machine. For the tests and for trying a situation by hand.

It answers Codex's requests with fixed steps, one per request. A step is a text or a script for Codex's `exec`
tool, through which the current models call every other tool (`tools.exec_command`, `tools.apply_patch`,
`tools.mcp__minsky__...`). So the client, its permission profile, its hooks and the server are the real ones; only what
the model says is made up.

  launch = scripted([js('text(await tools.exec_command({cmd: "ls"}))'), say('Done.')])
  run.session('short', ..., launch=launch)
"""
import json, socketserver, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agent import client
from agent.comparison import codex_live

KEY = 'COMPARISON_SCRIPTED_KEY'


def say(text, phase='final_answer'):
    return dict(type='message', role='assistant', phase=phase, content=[dict(type='output_text', text=text)])


def js(code):
    return dict(type='custom_tool_call', name='exec', status='completed', input=code)


def call(tool, **arguments):
    """One call of the server's TOOL. Its answer is printed in the form the project's task-spec guard tells Codex
    to use: it looks for the whole text of a task in the record before it lets a workspace start."""
    sent = ', '.join(f'{name}: {json.dumps(value)}' for name, value in arguments.items())
    return js(f'text((await tools.mcp__minsky__{tool}({{{sent}}})).content[0].text)')


def shell(command):
    return js(f'text(await tools.exec_command({json.dumps(dict(cmd=command))}))')


def patch(path, old, new):
    """Replace the line OLD of the file PATH by NEW. Codex looks for OLD before it asks anybody."""
    lines = ['*** Begin Patch', f'*** Update File: {path}', '@@', '-' + old, '+' + new, '*** End Patch']
    return js(f'text(await tools.apply_patch({json.dumps(chr(10).join(lines))}))')


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):  # without the name lookup of HTTPServer.server_bind
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address


class Scripted:
    """The endpoint, on a free port. STEPS are given out in order; the last one is repeated."""

    def __init__(self, steps):
        self.steps, self.asked = list(steps), 0
        self.httpd = _Server(('127.0.0.1', 0), self.handler())
        self.port = self.httpd.server_address[1]

    def __enter__(self):
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()

    def next(self):
        n, self.asked = self.asked, self.asked + 1
        step = dict(self.steps[min(n, len(self.steps) - 1)], id=f'item_{n}')
        return n, dict(step, call_id=f'call_{n}') if step['type'] == 'custom_tool_call' else step

    def handler(outer):
        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', '23')
                self.end_headers()
                self.wfile.write(b'{"data":[],"models":[]}')

            def do_POST(self):
                self.rfile.read(int(self.headers.get('content-length', 0)))
                n, item = outer.next()
                spent = dict(input_tokens=10, input_tokens_details=None, output_tokens=2, output_tokens_details=None, total_tokens=12)
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.send_header('connection', 'close')
                self.end_headers()
                for event in (dict(type='response.created', response=dict(id=f'response_{n}')),
                              dict(type='response.output_item.added', output_index=0, item=item),
                              dict(type='response.output_item.done', output_index=0, item=item),
                              dict(type='response.completed', response=dict(id=f'response_{n}', usage=spent))):
                    self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
                self.close_connection = True
        return Handler


def scripted(steps, timeout=300):
    """A `launch` for run.session: the real Codex program with STEPS in place of the model."""
    def launch(command, d, env, base, prompt):
        config = d.parent.parent / codex_live.HOME / 'config.toml'
        with Scripted(steps) as endpoint:
            provider = dict(name='scripted', base_url=f'http://127.0.0.1:{endpoint.port}/v1', env_key=KEY, wire_api='responses')
            kept = [line for line in config.read_text().splitlines() if not line.startswith('"forced_login_method"')]
            config.write_text('\n'.join(['model_provider = "scripted"', *kept, codex_live.tables(provider, ('model_providers', 'scripted'))]) + '\n')
            return client.runproc([*command, '--', prompt], d, dict(env, **{KEY: 'made-up'}), base, timeout)
    return launch
