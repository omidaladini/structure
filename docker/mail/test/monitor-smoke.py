"""Real monitor TTY with delayed read-only RPCs; no Docker, credentials, or agents."""
import fcntl, http.server, json, os, pty, re, select, socketserver, struct, subprocess, tempfile, termios, threading, time
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='mail-monitor-probe-') as tmp:
    operations = []
    delayed = threading.Event()
    older_requested = threading.Event()
    hold_refresh = threading.Event()
    data = [dict(id=str(i), ordinal=str(i), sender='claude', recipient='codex', body=f'MESSAGE {i:03d}\n'+'test line\n'*4, created_at='2026-09-27T12:00:00Z', ack_at=None) for i in range(1, 121)]
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            req=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            operations.append(req['op'])
            if req['op']=='history':
                before=req['args'].get('before')
                if before:
                    older_requested.set()
                    time.sleep(.3)
                    result=[m for m in reversed(data) if int(m['ordinal'])<int(before)][:100]
                else:
                    if hold_refresh.is_set(): delayed.set(); time.sleep(1.5)
                    result=list(reversed(data))[:100]
            elif req['op']=='list_agents': result=[]
            else: raise AssertionError('Monitor attempted mutation: '+req['op'])
            raw=json.dumps(result).encode()
            try:
                self.send_response(200); self.send_header('Content-Length',str(len(raw))); self.end_headers(); self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The test can stop the monitor while a delayed poll is in flight.
    class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer): daemon_threads=True
    server=Server(tmp+'/mail.sock',Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    Path(tmp+'/context.json').write_text(json.dumps(dict(socket=tmp+'/mail.sock',token='synthetic-monitor')))
    master,slave=pty.openpty(); fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',30,100,0,0))
    child=subprocess.Popen(['node',os.environ.get('MONITOR_FILE',str(ROOT/'dist/monitor.mjs'))],stdin=slave,stdout=slave,stderr=slave,env={**os.environ,'STRUCTURE_MAIL_MONITOR':tmp+'/context.json'})
    os.close(slave); output=b''
    def drain(seconds=.1):
        global output
        until=time.monotonic()+seconds
        while time.monotonic()<until:
            if select.select([master],[],[],.02)[0]: output+=os.read(master,65536)
    def rows():
        result={}
        for row,body in re.findall(rb'\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;1H\x1b\[2K|$)',output,re.S):
            result[int(row)]=re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]',b'',body).decode(errors='replace')
        return result
    def wait(check,why,timeout=4):
        until=time.monotonic()+timeout
        while time.monotonic()<until:
            drain()
            if check(): return
        raise AssertionError(why+'\n'+str(rows()))
    try:
        wait(lambda:'LIVE' in rows().get(1,''),'initial display')
        os.write(master,b'\x1b[<64;12;10M')
        wait(lambda:'SCROLL' in rows().get(1,''),'mouse wheel did not scroll')
        assert 'all agents' in rows()[1], 'mouse coordinates changed the filter'
        os.write(master,b'\x1b[<0;3;1M\x1b[<0;3;1m'); drain()
        assert 'all agents' in rows()[1]
        os.write(master,b'\x1b[H'); drain()
        hold_refresh.set()
        wait(delayed.is_set,'refresh was not delayed')
        os.write(master,b'\x1b[5~')
        wait(older_requested.is_set,'Page Up lost while refresh was in flight',timeout=1)
        wait(lambda:any('MESSAGE 018' in line or 'MESSAGE 019' in line or 'MESSAGE 020' in line for line in rows().values()),'older page not revealed')
        os.write(master,b'\x1b[F'); wait(lambda:'LIVE' in rows().get(1,''),'End did not resume live view')
        # Late history must not undo End pressed while that request is pending.
        hold_refresh.clear(); older_requested.clear()
        os.write(master,b'\x1b[H\x1b[5~')
        wait(older_requested.is_set,'second history request')
        os.write(master,b'\x1b[F'); drain(.6)
        assert 'LIVE' in rows().get(1,''), 'late history response overrode End'
        assert set(operations)<= {'history','list_agents'}
        print('Monitor TTY: mouse wheel/click decoding, scrolling during delayed refresh, older history, End, read-only RPCs passed')
    finally:
        child.terminate()
        try: child.wait(timeout=2)
        except subprocess.TimeoutExpired: child.kill(); child.wait()
        os.close(master); server.shutdown(); server.server_close()
