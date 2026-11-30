#!/usr/bin/env python3
"""Classroom application. Python 3 standard library; no external services."""
import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time
from datetime import datetime, timezone, timedelta
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
BANK = json.loads((ROOT / 'questions.json').read_text())
DB = Path(os.environ.get('CLASSROOM_DB', str(ROOT / '.local/classroom.sqlite3')))
FAILURES = {}


def connect():
    con = sqlite3.connect(DB, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA foreign_keys=ON')
    return con


def password(pin, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.scrypt(pin.encode(), salt=salt.encode(), n=16384, r=8, p=1).hex()
    return salt + ':' + digest


def matches(pin, stored):
    return hmac.compare_digest(password(pin, stored.split(':')[0]), stored)


def init_db():
    DB.parent.mkdir(parents=True, exist_ok=True)
    with connect() as con:
        con.execute('PRAGMA journal_mode=WAL')
        con.executescript('''
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS students (id TEXT PRIMARY KEY, name TEXT NOT NULL,
          norm TEXT NOT NULL, class_name TEXT NOT NULL, pin TEXT NOT NULL,
          allow_retry INTEGER NOT NULL DEFAULT 0, UNIQUE(norm,class_name));
        CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, role TEXT NOT NULL,
          student_id TEXT, expires REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id),
          track TEXT NOT NULL, status TEXT NOT NULL, started REAL NOT NULL, updated REAL NOT NULL,
          finished REAL, position INTEGER NOT NULL, ordering TEXT NOT NULL, responses TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0);
        CREATE UNIQUE INDEX IF NOT EXISTS one_active ON attempts(student_id) WHERE status='active';
        ''')
        con.execute('INSERT OR IGNORE INTO settings VALUES (?,?)', ('teacher_pin', password('1234')))
        con.execute('INSERT OR IGNORE INTO settings VALUES (?,?)', ('must_change', '1'))
    os.chmod(DB, 0o600)


def normalize_formula(value):
    return ''.join(p if i % 2 else re.sub(r'\s+', '', p.upper()).replace(',', ';')
                   for i, p in enumerate(re.split(r'("(?:[^"]|"")*")', value or '')))


def evaluate(q, response):
    if 'options' in q:
        ok = type(response) is int and response == q['correct']
        user = q['options'][response] if type(response) is int and 0 <= response < len(q['options']) else 'Жауап берілмеген'
        return ok, user, q['options'][q['correct']]
    if q['type'] == 'formula_input':
        response = response if isinstance(response, str) else ''
        return any(normalize_formula(response) == normalize_formula(a) for a in q['acceptedAnswers']), response or 'Жауап берілмеген', q['displayAnswer']
    response = response if isinstance(response, dict) else {}
    cells = [(row[0], c) for row in q['tableRows'] for c in row if isinstance(c, dict)]
    return (all(response.get(c['inputId']) == c['answer'] for _, c in cells),
            ' | '.join(f"{name}: {response.get(c['inputId'], '—')}" for name, c in cells),
            ' | '.join(f"{name}: {c['answer']}" for name, c in cells))


def questions(attempt):
    tr = BANK['tracks'][attempt['track']]
    by_id = {q['id']: q for q in tr['questions']}
    return [by_id[i] for i in json.loads(attempt['ordering'])]


def answered(q, r):
    if 'options' in q:
        return type(r) is int and 0 <= r < len(q['options'])
    if q['type'] == 'formula_input':
        return isinstance(r, str) and r.strip().startswith('=') and 2 <= len(r.strip()) <= 2000
    return isinstance(r, dict) and all(r.get(c['inputId']) in c['options']
        for row in q['tableRows'] for c in row if isinstance(c, dict))


def valid_draft(q,r):
    if r is None: return True
    if 'options' in q: return type(r) is int and 0<=r<len(q['options'])
    if q['type']=='formula_input': return isinstance(r,str) and len(r)<=2000
    cells={c['inputId']:c for row in q['tableRows'] for c in row if isinstance(c,dict)}
    return isinstance(r,dict) and all(k in cells and v in cells[k]['options'] for k,v in r.items())


def finish_expired(con):
    now = time.time()
    con.execute("UPDATE attempts SET status='completed', finished=started+2700 WHERE status='active' AND started+2700<=?", (now,))


def serialize(a, details=False):
    qs, rs = questions(a), json.loads(a['responses'])
    completed = a['status'] == 'completed'
    result = dict(id=a['id'], trackId=a['track'], trackTitle=BANK['tracks'][a['track']]['title'],
        status=a['status'], started=a['started'], updated=a['updated'], deadline=a['started']+2700,
        position=a['position'], total=len(qs), answered=sum(answered(q,r) for q,r in zip(qs,rs)),
        revision=a['revision'], online=time.time()-a['updated']<20 and not completed)
    if completed:
        breakdown = []
        for i, (q, r) in enumerate(zip(qs, rs)):
            ok, user, correct = evaluate(q, r)
            breakdown.append(dict(qNum=i+1, questionId=q['id'], prompt=q['prompt'], objective=q['objective'],
                explanation=q['explanation'], isCorrect=ok, userText=user, correctText=correct))
        score = sum(b['isCorrect'] for b in breakdown)
        result.update(score=score, percentage=round(score/len(qs)*100),
            durationSec=round(a['finished']-a['started']),
            dateStr=datetime.fromtimestamp(a['finished'], timezone(timedelta(hours=5))).strftime('%d.%m.%Y %H:%M'))
        if details:
            result['breakdown'] = breakdown
    elif details:
        safe = []
        for q in qs:
            item = {k:v for k,v in q.items() if k not in ('correct','acceptedAnswers','displayAnswer','explanation')}
            if 'tableRows' in item:
                item['tableRows'] = [[{k:v for k,v in c.items() if k!='answer'} if isinstance(c,dict) else c for c in row] for row in item['tableRows']]
            safe.append(item)
        result.update(questions=safe, responses=rs)
    return result


class APIError(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


class Handler(BaseHTTPRequestHandler):
    server_version = 'Classroom/1.0'

    def log_message(self, fmt, *args):
        pass  # Do not log credentials, student names, request bodies or cookies.

    def send_json(self, value, status=200, cookie=None):
        payload = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(payload)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if cookie:
            self.send_header('Set-Cookie', cookie)
        self.end_headers()
        self.wfile.write(payload)

    def auth(self, con, role):
        cookies = SimpleCookie(self.headers.get('Cookie',''))
        token = cookies.get(role+'_session')
        digest = hashlib.sha256(token.value.encode()).hexdigest() if token else ''
        row = con.execute('SELECT * FROM sessions WHERE token=? AND role=? AND expires>?', (digest,role,time.time())).fetchone()
        if not row:
            raise APIError(401, 'Кабинетке қайта кіріңіз.')
        return row

    def session(self, con, role, student=None):
        token = secrets.token_urlsafe(32)
        con.execute('INSERT INTO sessions VALUES (?,?,?,?)', (hashlib.sha256(token.encode()).hexdigest(),role,student,time.time()+43200))
        secure = '; Secure' if self.headers.get('X-Forwarded-Proto')=='https' else ''
        return f'{role}_session={token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=43200'+secure

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith('/api/'):
            self.dispatch('GET', path)
            return
        files = {'/':'index.html','/index.html':'index.html','/app.js':'app.js','/style.css':'style.css'}
        if path not in files:
            self.send_error(404)
            return
        data = (ROOT/'web'/files[path]).read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', {'html':'text/html; charset=utf-8','js':'text/javascript; charset=utf-8','css':'text/css; charset=utf-8'}[files[path].split('.')[-1]])
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        self.dispatch('POST', urlsplit(self.path).path)

    def dispatch(self, method, path):
        try:
            body = {}
            if method=='POST':
                origin = self.headers.get('Origin')
                if origin and urlsplit(origin).netloc != self.headers.get('Host'):
                    raise APIError(403, 'Сұраныс көзі рұқсат етілмеген.')
                length = int(self.headers.get('Content-Length','0'))
                if length>150000 or self.headers.get_content_type()!='application/json':
                    raise APIError(400, 'Сұраныс пішімі қате.')
                body = json.loads(self.rfile.read(length) or b'{}')
                if not isinstance(body,dict): raise APIError(400,'Сұраныс пішімі қате.')
            with connect() as con:
                if method=='POST': con.execute('BEGIN IMMEDIATE')
                finish_expired(con)
                value, cookie = self.route(con, method, path, body)
            self.send_json(value, cookie=cookie)
        except APIError as e:
            self.send_json({'error':e.message}, e.status)
        except (ValueError, TypeError, KeyError, AttributeError):
            self.send_json({'error':'Деректер пішімін тексеріңіз.'},400)
        except sqlite3.Error:
            self.send_json({'error':'Дерекқор бос емес. Қайта көріңіз.'},503)

    def route(self, con, method, path, b):
        if path=='/api/config' and method=='GET':
            return dict(classes=BANK['classes'],cards=BANK['cards'],tracks=[dict(id=t['id'],title=t['title'],total=len(t['questions'])) for t in BANK['tracks'].values()]),None
        if path in ('/api/student/login','/api/teacher/login') and method=='POST':
            role = path.split('/')[2]
            key = (self.client_address[0],role)
            recent = [t for t in FAILURES.get(key,[]) if t>time.time()-60]
            if len(recent)>=12: raise APIError(429,'Көп қате әрекет. Бір минуттан кейін көріңіз.')
            pin = b.get('pin','')
            if not isinstance(pin,str) or not re.fullmatch(r'\d{4,10}',pin):
                raise APIError(400,'Код 4–10 цифрдан тұруы керек.')
            if role=='teacher':
                stored = con.execute("SELECT value FROM settings WHERE key='teacher_pin'").fetchone()[0]
                if not matches(pin,stored):
                    FAILURES[key]=recent+[time.time()]
                    raise APIError(401,'Мұғалім коды қате.')
                cookie=self.session(con,role)
                return dict(ok=True,mustChange=con.execute("SELECT value FROM settings WHERE key='must_change'").fetchone()[0]=='1'),cookie
            name=' '.join(str(b.get('name','')).split())
            cls=b.get('className')
            if not 3<=len(name)<=100 or cls not in BANK['classes']:
                raise APIError(400,'Аты-жөніңіз бен сыныбыңызды тексеріңіз.')
            row=con.execute('SELECT * FROM students WHERE norm=? AND class_name=?',(name.casefold(),cls)).fetchone()
            if row and not matches(pin,row['pin']):
                FAILURES[key]=recent+[time.time()]
                raise APIError(401,'Оқушының жеке коды қате.')
            if not row:
                if not b.get('register'): raise APIError(404,'Тіркелгі табылмады. «Жаңа оқушы: тіркелу» батырмасын таңдаңыз.')
                sid=secrets.token_hex(12)
                con.execute('INSERT INTO students(id,name,norm,class_name,pin) VALUES (?,?,?,?,?)',(sid,name,name.casefold(),cls,password(pin)))
            else:
                if b.get('register'): raise APIError(409,'Бұл оқушы тіркелген. «Кіру» батырмасын таңдаңыз.')
                sid=row['id']
            return dict(ok=True),self.session(con,role,sid)
        role='teacher' if path.startswith('/api/teacher/') else 'student'
        sess=self.auth(con,role)
        if path.endswith('/logout') and method=='POST':
            con.execute('DELETE FROM sessions WHERE token=?',(sess['token'],))
            return dict(ok=True),f'{role}_session=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0'
        if role=='teacher':
            if path=='/api/teacher/pin' and method=='POST':
                stored=con.execute("SELECT value FROM settings WHERE key='teacher_pin'").fetchone()[0]
                if not matches(str(b.get('current','')),stored): raise APIError(403,'Қазіргі код қате.')
                new=b.get('pin','')
                if not isinstance(new,str) or not re.fullmatch(r'\d{4,10}',new) or new=='1234': raise APIError(400,'Жаңа код 1234-тен өзгеше, 4–10 цифр болсын.')
                con.execute("UPDATE settings SET value=? WHERE key='teacher_pin'",(password(new),))
                con.execute("UPDATE settings SET value='0' WHERE key='must_change'")
                con.execute("DELETE FROM sessions WHERE role='teacher' AND token<>?",(sess['token'],))
                return dict(ok=True),None
            if path=='/api/teacher/dashboard' and method=='GET':
                students=[dict(id=r['id'],name=r['name'],className=r['class_name']) for r in con.execute('SELECT * FROM students ORDER BY class_name,name')]
                attempts=[]
                for a in con.execute('SELECT a.*,s.name,s.class_name FROM attempts a JOIN students s ON s.id=a.student_id ORDER BY a.started DESC'):
                    attempts.append(dict(serialize(a),studentId=a['student_id'],studentName=a['name'],studentClass=a['class_name']))
                return dict(students=students,attempts=attempts,mustChange=con.execute("SELECT value FROM settings WHERE key='must_change'").fetchone()[0]=='1',serverTime=time.time()),None
            if path=='/api/teacher/attempt' and method=='POST':
                a=con.execute('SELECT * FROM attempts WHERE id=?',(b.get('id'),)).fetchone()
                if not a: raise APIError(404,'Жұмыс табылмады.')
                return serialize(a,True),None
            if path=='/api/teacher/retry' and method=='POST':
                con.execute('UPDATE students SET allow_retry=1 WHERE id=?',(b.get('studentId'),))
                return dict(ok=True),None
        else:
            sid=sess['student_id']
            student=con.execute('SELECT * FROM students WHERE id=?',(sid,)).fetchone()
            if path=='/api/student/me' and method=='GET':
                attempts=[serialize(a,True) for a in con.execute('SELECT * FROM attempts WHERE student_id=? ORDER BY started DESC',(sid,))]
                return dict(student=dict(name=student['name'],className=student['class_name']),attempts=attempts,allowRetry=bool(student['allow_retry'])),None
            if path=='/api/student/start' and method=='POST':
                a=con.execute("SELECT * FROM attempts WHERE student_id=? AND status='active'",(sid,)).fetchone()
                if not a:
                    done=con.execute("SELECT 1 FROM attempts WHERE student_id=? AND status='completed'",(sid,)).fetchone()
                    if done and not student['allow_retry']: raise APIError(409,'Жұмыс аяқталған. Қайта орындауға мұғалім рұқсат береді.')
                    track='grade7' if student['class_name'].startswith('7') else 'grade8'
                    order=[q['id'] for q in BANK['tracks'][track]['questions']]
                    secrets.SystemRandom().shuffle(order)
                    aid=secrets.token_hex(12);now=time.time()
                    con.execute('INSERT INTO attempts(id,student_id,track,status,started,updated,position,ordering,responses) VALUES (?,?,?,?,?,?,?,?,?)',
                        (aid,sid,track,'active',now,now,0,json.dumps(order),json.dumps([None]*len(order))))
                    con.execute('UPDATE students SET allow_retry=0 WHERE id=?',(sid,))
                    a=con.execute('SELECT * FROM attempts WHERE id=?',(aid,)).fetchone()
                return serialize(a,True),None
            if path in ('/api/student/progress','/api/student/finish') and method=='POST':
                a=con.execute('SELECT * FROM attempts WHERE id=? AND student_id=?',(b.get('id'),sid)).fetchone()
                if not a: raise APIError(404,'Жұмыс табылмады.')
                if a['status']=='completed': return serialize(a,True),None
                rs=b.get('responses');pos=b.get('position');qs=questions(a)
                if b.get('revision')!=a['revision']: raise APIError(409,'Жұмыс басқа бетте өзгертілді. Бетті жаңартып, жалғастырыңыз.')
                if not isinstance(rs,list) or len(rs)!=len(qs) or type(pos) is not int or not 0<=pos<len(qs): raise APIError(400,'Жауаптар пішімі қате.')
                if any(not valid_draft(q,r) for q,r in zip(qs,rs)): raise APIError(400,'Жауап пішімі қате.')
                # Prior submitted answers and future answers cannot be rewritten from another client.
                old=json.loads(a['responses'])
                if pos not in (a['position'],a['position']+1) or rs[:a['position']]!=old[:a['position']] or rs[a['position']+1:]!=old[a['position']+1:]:
                    raise APIError(400,'Сұрақтардың ретін сақтаңыз.')
                if pos>a['position'] and not answered(qs[a['position']],rs[a['position']]): raise APIError(400,'Алдымен жауап беріңіз.')
                finish=path.endswith('/finish')
                if finish and (pos!=len(qs)-1 or not all(answered(q,r) for q,r in zip(qs,rs))): raise APIError(400,'Барлық сұраққа жауап беріңіз.')
                now=time.time()
                con.execute('UPDATE attempts SET responses=?,position=?,updated=?,revision=revision+1,status=?,finished=? WHERE id=?',
                    (json.dumps(rs,ensure_ascii=False),pos,now,'completed' if finish else 'active',now if finish else None,a['id']))
                return serialize(con.execute('SELECT * FROM attempts WHERE id=?',(a['id'],)).fetchone(),True),None
        raise APIError(404,'Сұраныс табылмады.')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--port',type=int,default=8000)
    parser.add_argument('--host',default='0.0.0.0')
    args=parser.parse_args()
    init_db()
    print(f'Classroom listening on {args.host}:{args.port}',flush=True)
    ThreadingHTTPServer((args.host,args.port),Handler).serve_forever()
