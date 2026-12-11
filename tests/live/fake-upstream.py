#!/usr/bin/env python3
"""v1-live-sync 测试夹具：假上游 + 控制口（纯测试夹具，不属于任何生产代码）。

监听 127.0.0.1:19999：
  POST *messages* / *chat/completions*   → 记录收到的完整请求（含全部头/体），吐 SSE
  GET  /__log?since=N                    → 取 n>N 的记录（含 completed / reply_ref）
  POST /__reset                          → 清空
  POST /__restart                        → 仅执行 `systemctl restart sub2api-v1` 并等其 active（硬编码，仅限该单元）
  GET  /__ping

回复内容 = 刻意的「跨语言口径探针」：中文、emoji、\\n、\\r\\n、\\t、引号、反斜杠、< & >、U+2028/2029、尾随空白，
长文本被切成多个 text_delta（> 一个 SSE chunk）。用户消息里的 [[f:xxx]] 指令切换行为：
  slow        每帧间隔 0.3s（给「中途停止」留时间）
  dribble     每帧再按 23 字节切碎写出（跨 TCP chunk 的行）
  ascii       JSON 用 \\uXXXX 转义（ensure_ascii=True）
  splitemoji  把一个 emoji 的两个 UTF-16 代理项拆到相邻两个 delta（非法单独存在，但拼接后合法）
  short       回复 "ok-<n>"（20 轮快速发送用）
  long        单段 ~30KB 正文
  nothink     即使请求带 thinking 也不发思考块
"""
import json, os, re, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = '/tmp/h5/live_upstream.jsonl'
ENTRIES = []
LOCK = threading.Lock()
COUNTER = [0]

def flags_of(msgs):
    last = ''
    for m in reversed(msgs):
        if m.get('role') == 'user':
            c = m.get('content')
            if isinstance(c, list):
                c = ''.join(b.get('text', '') for b in c if isinstance(b, dict))
            last = c if isinstance(c, str) else ''
            break
    return set(re.findall(r'\[\[f:([a-z]+)\]\]', last))

PAD = '长文本填充段落——The quick brown fox jumps over the lazy dog 0123456789 “引号”‘单引号’ …… '

def reply_pieces(n, flags):
    """返回 (pieces, ref_text)。pieces 为每个 delta 的 python str（可含孤立代理项）；ref_text 为拼接后的真实文本。"""
    if 'short' in flags:
        t = 'ok-%d' % n
        return [t], t
    head = ' 回复#%d：你好，世界🙂👨\u200d👩\u200d👧 "双引号" \'单引号\' \\反斜杠\\ \\n字面 \\u00e9字面 <b>&amp;</b> > & 制表\t符\n第二行\r\n第三行\u2028行分隔\u2029段分隔 é ñ 日本語 한국어 ' % n
    if 'splitemoji' in flags:
        a = head + 'A'
        b = 'B'
        pieces = [a + '\ud83d', '\ude42' + b]
        pad = (PAD * 40)
        pieces += [pad[i:i + 700] for i in range(0, len(pad), 700)]
        pieces.append('  \n')
        ref = ''.join(pieces).encode('utf-16', 'surrogatepass').decode('utf-16')
        return pieces, ref
    size = 30000 if 'long' in flags else 4200
    body = (PAD * (size // len(PAD) + 1))[:size]
    pieces = [head] + [body[i:i + 700] for i in range(0, len(body), 700)] + ['末尾空白  \n\n']
    return pieces, ''.join(pieces)

class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'
    def log_message(self, *a): pass

    def _json(self, code, obj):
        b = json.dumps(obj, ensure_ascii=True).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

    def do_GET(self):
        if self.path.startswith('/__ping'):
            return self._json(200, {'ok': True})
        if self.path.startswith('/__log'):
            m = re.search(r'since=(\d+)', self.path)
            since = int(m.group(1)) if m else 0
            with LOCK:
                out = [e for e in ENTRIES if e['n'] > since]
            return self._json(200, {'entries': out})
        self._json(404, {'error': 'nf'})

    def do_POST(self):
        if self.path.startswith('/__reset'):
            with LOCK: ENTRIES.clear()
            return self._json(200, {'ok': True})
        if self.path.startswith('/__restart'):
            before = subprocess.run(['systemctl', 'show', 'sub2api-v1', '-p', 'MainPID', '--value'], capture_output=True, text=True).stdout.strip()
            r = subprocess.run(['systemctl', 'restart', 'sub2api-v1'], capture_output=True, text=True)
            time.sleep(0.5)
            act = subprocess.run(['systemctl', 'is-active', 'sub2api-v1'], capture_output=True, text=True).stdout.strip()
            after = subprocess.run(['systemctl', 'show', 'sub2api-v1', '-p', 'MainPID', '--value'], capture_output=True, text=True).stdout.strip()
            return self._json(200, {'rc': r.returncode, 'active': act, 'pidBefore': before, 'pidAfter': after})
        n_len = int(self.headers.get('Content-Length', '0'))
        raw = self.rfile.read(n_len)
        try: j = json.loads(raw)
        except Exception: j = {}
        is_resp = '/responses' in self.path
        is_chat = 'chat/completions' in self.path
        def txt(c):
            if isinstance(c, list):
                return ''.join(b.get('text', '') for b in c if isinstance(b, dict))
            return c if isinstance(c, str) else ''
        if is_resp and isinstance(j, dict):
            msgs = [{'role': it.get('role'), 'content': txt(it.get('content'))} for it in j.get('input', []) if isinstance(it, dict) and it.get('type', 'message') == 'message']
            if isinstance(j.get('instructions'), str) and j['instructions']:
                msgs = [{'role': 'system', 'content': j['instructions']}] + msgs
        else:
            msgs = j.get('messages', []) if isinstance(j, dict) else []
        flags = flags_of(msgs)
        thinking = isinstance(j.get('thinking'), dict) and j['thinking'].get('type') == 'enabled' and 'nothink' not in flags
        with LOCK:
            COUNTER[0] += 1
            n = COUNTER[0]
        pieces, ref = reply_pieces(len(msgs), flags)
        entry = {'n': n, 'ts': time.time(), 'path': self.path, 'len': len(raw), 'body': j,
                 'headers': {k.lower(): v for k, v in self.headers.items()},
                 'flags': sorted(flags), 'norm_messages': msgs, 'thinking': thinking, 'completed': False,
                 'reply_ref': ref.encode('utf-16', 'surrogatepass').decode('utf-16')}
        with LOCK: ENTRIES.append(entry)
        try:
            with open(LOG, 'a') as f: f.write(json.dumps(entry, ensure_ascii=True) + '\n')
        except Exception: pass
        ea = 'ascii' in flags or 'splitemoji' in flags
        dump = lambda o: json.dumps(o, ensure_ascii=ea)
        def ev(t, d): return ('event: %s\ndata: %s\n\n' % (t, dump(d))).encode('utf-8', 'surrogatepass' if not ea else 'strict')
        def dat(d): return ('data: %s\n\n' % dump(d)).encode('utf-8', 'surrogatepass' if not ea else 'strict')
        frames = []
        model = j.get('model', 'm')
        if is_resp:
            frames.append(ev('response.created', {'type': 'response.created', 'response': {'id': 'resp_1', 'object': 'response', 'status': 'in_progress', 'model': model, 'output': []}}))
            frames.append(ev('response.output_item.added', {'type': 'response.output_item.added', 'output_index': 0, 'item': {'id': 'msg_1', 'type': 'message', 'status': 'in_progress', 'role': 'assistant', 'content': []}}))
            frames.append(ev('response.content_part.added', {'type': 'response.content_part.added', 'item_id': 'msg_1', 'output_index': 0, 'content_index': 0, 'part': {'type': 'output_text', 'text': ''}}))
            if thinking:
                for tpart in ('THINKING-MARKER-思考一', ' THINKING-MARKER-思考二🤔'):
                    frames.append(ev('response.reasoning_summary_text.delta', {'type': 'response.reasoning_summary_text.delta', 'item_id': 'rs_1', 'output_index': 0, 'summary_index': 0, 'delta': tpart}))
            for p in pieces:
                frames.append(ev('response.output_text.delta', {'type': 'response.output_text.delta', 'item_id': 'msg_1', 'output_index': 0, 'content_index': 0, 'delta': p}))
            full = ''.join(pieces)
            frames.append(ev('response.output_text.done', {'type': 'response.output_text.done', 'item_id': 'msg_1', 'output_index': 0, 'content_index': 0, 'text': full}))
            frames.append(ev('response.completed', {'type': 'response.completed', 'response': {'id': 'resp_1', 'object': 'response', 'status': 'completed', 'model': model, 'output': [{'id': 'msg_1', 'type': 'message', 'status': 'completed', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': full}]}], 'usage': {'input_tokens': 50, 'output_tokens': 7, 'total_tokens': 57}}}))
        elif not is_chat:
            frames.append(ev('message_start', {'type': 'message_start', 'message': {'id': 'msg_1', 'type': 'message', 'role': 'assistant', 'model': model, 'content': [], 'usage': {'input_tokens': 50, 'output_tokens': 1}}}))
            idx = 0
            if thinking:
                frames.append(ev('content_block_start', {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'thinking', 'thinking': ''}}))
                for tpart in ('THINKING-MARKER-思考一', ' THINKING-MARKER-思考二🤔'):
                    frames.append(ev('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'thinking_delta', 'thinking': tpart}}))
                frames.append(ev('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'signature_delta', 'signature': 'SIG-MARKER-abc'}}))
                frames.append(ev('content_block_stop', {'type': 'content_block_stop', 'index': 0}))
                idx = 1
            frames.append(ev('content_block_start', {'type': 'content_block_start', 'index': idx, 'content_block': {'type': 'text', 'text': ''}}))
            for p in pieces:
                frames.append(ev('content_block_delta', {'type': 'content_block_delta', 'index': idx, 'delta': {'type': 'text_delta', 'text': p}}))
            frames.append(ev('content_block_stop', {'type': 'content_block_stop', 'index': idx}))
            frames.append(ev('message_delta', {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn'}, 'usage': {'output_tokens': 7}}))
            frames.append(ev('message_stop', {'type': 'message_stop'}))
        else:
            base = {'id': 'chatcmpl-1', 'object': 'chat.completion.chunk', 'created': 1, 'model': model}
            frames.append(dat(dict(base, choices=[{'index': 0, 'delta': {'role': 'assistant', 'content': ''}, 'finish_reason': None}])))
            if thinking:
                for tpart in ('THINKING-MARKER-思考一', ' THINKING-MARKER-思考二🤔'):
                    frames.append(dat(dict(base, choices=[{'index': 0, 'delta': {'reasoning_content': tpart}, 'finish_reason': None}])))
            for p in pieces:
                frames.append(dat(dict(base, choices=[{'index': 0, 'delta': {'content': p}, 'finish_reason': None}])))
            frames.append(dat(dict(base, choices=[{'index': 0, 'delta': {}, 'finish_reason': 'stop'}])))
            frames.append(dat(dict(base, choices=[], usage={'prompt_tokens': 50, 'completion_tokens': 7, 'total_tokens': 57})))
            frames.append(b'data: [DONE]\n\n')
        gap = 0.3 if 'slow' in flags else 0.003
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream'); self.send_header('Cache-Control', 'no-cache')
            self.end_headers(); self.wfile.flush()
            for fr in frames:
                if 'dribble' in flags:
                    for i in range(0, len(fr), 23):
                        self.wfile.write(fr[i:i + 23]); self.wfile.flush(); time.sleep(0.001)
                else:
                    self.wfile.write(fr); self.wfile.flush()
                time.sleep(gap)
            entry['completed'] = True
        except Exception:
            entry['completed'] = False

if __name__ == '__main__':
    os.makedirs('/tmp/h5', exist_ok=True)
    ThreadingHTTPServer(('127.0.0.1', 19999), H).serve_forever()
