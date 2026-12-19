"""Scripted, loopback-only model endpoints that drive the REAL Claude Code and Codex binaries offline.

There is no model here. Each server replays a fixed Script: one tool call per turn, chosen from the previous
tool result by plain Python, then a final text turn. That keeps the CLIs, their tool registration, their tool
execution and every adapter real while spending nothing and contacting no provider. The servers bind 127.0.0.1
only, and the CLIs run under a sandbox profile whose only permitted remote is this port (and the ASP endpoint).

* AnthropicServer speaks the Messages API SSE stream (`POST /v1/messages`), as `ANTHROPIC_BASE_URL` targets.
* ResponsesServer speaks the Responses API SSE stream (`POST /v1/responses`), as a Codex custom
  `model_providers.<id>` with `wire_api = "responses"` targets.

Both record, per request, the tool names the CLI advertised (registration evidence) and the tool result it sent
back (invocation evidence). Neither stores request bodies beyond those fields.
"""
from __future__ import annotations
import json, socketserver, threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable

Step = Callable[[str, list], 'tuple[str, dict] | None']  # (previous tool output, advertised tools) -> call or None


@dataclass
class Script:
    steps: list
    final_text: str = 'done'
    outputs: list = field(default_factory=list)  # tool results the CLI returned, in order
    errors: list = field(default_factory=list)  # a step that could not be built (e.g. its tool was not advertised)

    def next_call(self, turn: int, last_output: str, tools: list):
        if turn >= len(self.steps) or self.errors:
            return None
        try:
            return self.steps[turn](last_output, tools) if callable(self.steps[turn]) else self.steps[turn]
        except Exception as exc:  # recorded and surfaced by the probe; the run then ends with the final text
            self.errors.append(f'step {turn}: {exc}'[:400])
            return None


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):
        # HTTPServer.server_bind does a reverse-DNS lookup (getfqdn) that hangs in a network-denied sandbox.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = '127.0.0.1', self.server_address[1]


class _Base:
    def __init__(self, script: Script):
        self.script, self.requests, self.lock = script, [], threading.Lock()
        handler = self._handler()
        self.httpd = _Server(('127.0.0.1', 0), handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()

    def advertised(self) -> set:
        return {t for r in self.requests for t in r.get('tools', [])}


def _output_text(o) -> str:
    """Codex returns an MCP tool's result as content items (sometimes JSON-encoded): reduce it to its text."""
    if isinstance(o, str):
        try:
            o = json.loads(o)
        except ValueError:
            return o
    if isinstance(o, list):
        return ''.join(_output_text(x) for x in o)
    if isinstance(o, dict):
        return o.get('text') or _output_text(o.get('content') or o.get('output') or '')
    return '' if o is None else str(o)


def _sse(event: str, data: dict) -> bytes:
    return f'event: {event}\ndata: {json.dumps(data)}\n\n'.encode()


class AnthropicServer(_Base):
    def _handler(self):
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _json(self, obj, code=200):
                out = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_GET(self):
                self._json({'type': 'error', 'error': {'type': 'not_found_error', 'message': 'scripted'}}, 404)

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers.get('content-length', 0))) or b'{}')
                if 'count_tokens' in self.path:
                    return self._json({'input_tokens': 1})
                tools = [t.get('name') for t in req.get('tools', [])]
                msgs = req.get('messages', [])
                results = [c for m in msgs if isinstance(m.get('content'), list) for c in m['content']
                           if c.get('type') == 'tool_result']
                last = ''
                if results:
                    content = results[-1].get('content')
                    last = content if isinstance(content, str) else ''.join(
                        b.get('text', '') for b in content or [] if isinstance(b, dict))
                with outer.lock:
                    outer.requests.append(dict(path=self.path, tools=tools, turn=len(results),
                                               last_output=last[:2000], stream=bool(req.get('stream'))))
                if not req.get('tools'):  # side requests (titles, summaries): answer plainly
                    if not req.get('stream'):
                        return self._json({'id': 'msg_side', 'type': 'message', 'role': 'assistant',
                                           'model': req.get('model'), 'content': [{'type': 'text', 'text': 'ok'}],
                                           'stop_reason': 'end_turn', 'stop_sequence': None,
                                           'usage': {'input_tokens': 1, 'output_tokens': 1}})
                call = outer.script.next_call(len(results), last, tools) if req.get('tools') else None
                if results:
                    outer.script.outputs.append(last)
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.end_headers()
                w = self.wfile.write
                w(_sse('message_start', {'type': 'message_start', 'message': {
                    'id': f'msg_{len(results)}', 'type': 'message', 'role': 'assistant', 'model': req.get('model'),
                    'content': [], 'stop_reason': None, 'stop_sequence': None,
                    'usage': {'input_tokens': 1, 'output_tokens': 1}}}))
                if call:
                    name, inp = call
                    w(_sse('content_block_start', {'type': 'content_block_start', 'index': 0, 'content_block': {
                        'type': 'tool_use', 'id': f'toolu_{len(results)}', 'name': name, 'input': {}}}))
                    w(_sse('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {
                        'type': 'input_json_delta', 'partial_json': json.dumps(inp)}}))
                    stop = 'tool_use'
                else:
                    w(_sse('content_block_start', {'type': 'content_block_start', 'index': 0,
                                                   'content_block': {'type': 'text', 'text': ''}}))
                    w(_sse('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {
                        'type': 'text_delta', 'text': outer.script.final_text}}))
                    stop = 'end_turn'
                w(_sse('content_block_stop', {'type': 'content_block_stop', 'index': 0}))
                w(_sse('message_delta', {'type': 'message_delta', 'delta': {'stop_reason': stop,
                                                                             'stop_sequence': None},
                                         'usage': {'output_tokens': 1}}))
                w(_sse('message_stop', {'type': 'message_stop'}))
        return H


class ResponsesServer(_Base):
    def _handler(self):
        outer = self

        class H(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def do_GET(self):
                out = b'{"data":[],"models":[]}'
                self.send_response(200)
                self.send_header('content-type', 'application/json')
                self.send_header('content-length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_POST(self):
                req = json.loads(self.rfile.read(int(self.headers.get('content-length', 0))) or b'{}')
                tools = []
                for t in req.get('tools', []):
                    tools.append(t.get('name') or t.get('type'))
                    for inner in t.get('tools', []) or []:  # namespaced tool groups
                        tools.append(f"{t.get('name')}/{inner.get('name')}")
                inp = req.get('input', []) or []
                outs = [i for i in inp if isinstance(i, dict) and i.get('type', '').endswith('_output')]
                last = ''
                if outs:
                    last = _output_text(outs[-1].get('output'))
                with outer.lock:
                    outer.requests.append(dict(path=self.path, tools=tools, turn=len(outs), last_output=last[:2000]))
                if outs:
                    outer.script.outputs.append(last)
                call = outer.script.next_call(len(outs), last, tools)
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.send_header('connection', 'close')
                self.end_headers()
                w = self.wfile.write
                w(_sse('response.created', {'type': 'response.created', 'response': {'id': f'resp_{len(outs)}'}}))
                if call:
                    name, args = call
                    item = {'type': 'function_call', 'id': f'fc_{len(outs)}', 'call_id': f'call_{len(outs)}',
                            'name': name, 'arguments': json.dumps(args)}
                    if '/' in name:  # a namespaced tool: Responses carries the namespace beside the name
                        item['namespace'], item['name'] = name.split('/', 1)
                else:
                    item = {'type': 'message', 'id': f'm_{len(outs)}', 'role': 'assistant',
                            'content': [{'type': 'output_text', 'text': outer.script.final_text}]}
                w(_sse('response.output_item.added', {'type': 'response.output_item.added', 'output_index': 0,
                                                      'item': item}))
                w(_sse('response.output_item.done', {'type': 'response.output_item.done', 'output_index': 0,
                                                     'item': item}))
                w(_sse('response.completed', {'type': 'response.completed', 'response': {
                    'id': f'resp_{len(outs)}', 'usage': {'input_tokens': 1, 'input_tokens_details': None,
                                                         'output_tokens': 1, 'output_tokens_details': None,
                                                         'total_tokens': 2}}}))
                self.wfile.flush()
                self.close_connection = True
        return H
