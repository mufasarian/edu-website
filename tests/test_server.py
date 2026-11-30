import concurrent.futures
import http.cookiejar
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, build_opener, HTTPCookieProcessor
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import server

class Client:
    def __init__(self,base):
        self.base=base
        self.opener=build_opener(HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def request(self,path,data=None):
        req=Request(self.base+path,data=json.dumps(data).encode() if data is not None else None,headers={'Content-Type':'application/json'} if data is not None else {})
        try:
            with self.opener.open(req) as r:return r.status,json.load(r)
        except HTTPError as e:return e.code,json.load(e)

class ClassroomTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.http=server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler)
        cls.base='http://127.0.0.1:'+str(cls.http.server_port)
        cls.thread=threading.Thread(target=cls.http.serve_forever,daemon=True);cls.thread.start()
    @classmethod
    def tearDownClass(cls):cls.http.shutdown();cls.http.server_close();cls.thread.join()
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();server.DB=Path(self.temp.name)/'data.sqlite3';server.init_db();server.FAILURES.clear()
        self.t=Client(self.base);self.s=Client(self.base)
    def tearDown(self):self.temp.cleanup()
    def ok(self,c,path,data=None):
        status,result=c.request(path,data);self.assertEqual(status,200,result);return result
    def login_teacher(self):self.ok(self.t,'/api/teacher/login',{'pin':'1234'})
    def register(self,c=None,name='Сынақ Оқушы',cls='7 «А»'):
        c=c or self.s;self.ok(c,'/api/student/login',dict(name=name,className=cls,pin='5678',register=True));return c
    def right(self,a):
        qs={q['id']:q for q in server.BANK['tracks'][a['trackId']]['questions']}
        def answer(q):
            if 'options' in q:return q['correct']
            if q['type']=='formula_input':return q['acceptedAnswers'][0]
            return {c['inputId']:c['answer'] for row in q['tableRows'] for c in row if isinstance(c,dict)}
        return [answer(qs[q['id']]) for q in a['questions']]
    def update(self,c,a,rs,pos,finish=False):
        return self.ok(c,'/api/student/'+('finish' if finish else 'progress'),dict(id=a['id'],responses=rs,position=pos,revision=a['revision']))
    def test_teacher_pin_change_sessions_and_restart(self):
        self.assertEqual(self.t.request('/api/teacher/dashboard')[0],401)
        self.login_teacher();other=Client(self.base);self.ok(other,'/api/teacher/login',{'pin':'1234'})
        self.assertEqual(self.t.request('/api/teacher/pin',dict(current='9999',pin='9876'))[0],403)
        self.ok(self.t,'/api/teacher/pin',dict(current='1234',pin='9876'))
        self.assertEqual(other.request('/api/teacher/dashboard')[0],401)
        server.init_db() # A restart cannot restore the default PIN.
        self.assertEqual(other.request('/api/teacher/login',{'pin':'1234'})[0],401)
        self.ok(other,'/api/teacher/login',{'pin':'9876'})
        self.assertFalse(self.ok(other,'/api/teacher/dashboard')['mustChange'])
    def test_progress_shared_resume_and_privacy(self):
        self.register();self.login_teacher();a=self.ok(self.s,'/api/student/start',{});answers=self.right(a);rs=a['responses'];rs[0]=answers[0]
        a=self.update(self.s,a,rs,1)
        dash=self.ok(self.t,'/api/teacher/dashboard');self.assertEqual(dash['attempts'][0]['position'],1);self.assertEqual(dash['attempts'][0]['answered'],1);self.assertTrue(dash['attempts'][0]['online'])
        second=Client(self.base);self.ok(second,'/api/student/login',dict(name='Сынақ Оқушы',className='7 «А»',pin='5678'))
        resumed=self.ok(second,'/api/student/start',{});self.assertEqual(resumed['id'],a['id']);self.assertEqual(resumed['questions'],a['questions']);self.assertEqual(resumed['responses'],rs)
        stranger=self.register(Client(self.base),'Басқа Оқушы');self.assertEqual(self.ok(stranger,'/api/student/me')['attempts'],[])
        self.assertEqual(stranger.request('/api/student/progress',dict(id=a['id']))[0],404)
        self.assertEqual(stranger.request('/api/teacher/dashboard')[0],401)
        self.assertNotIn('correct',resumed['questions'][0]);self.assertNotIn('explanation',resumed['questions'][0])
    def test_completion_statistics_retake_and_idempotent_finish(self):
        self.register(cls='8 «Д»');a=self.ok(self.s,'/api/student/start',{});answers=self.right(a);rs=a['responses']
        for i in range(a['total']):
            rs[i]=answers[i];a=self.update(self.s,a,rs,min(i+1,a['total']-1),i==a['total']-1)
        self.assertEqual(a['score'],22);self.assertEqual(a['percentage'],100)
        self.assertEqual(self.ok(self.s,'/api/student/me')['attempts'][0]['score'],22)
        again=self.ok(self.s,'/api/student/finish',dict(id=a['id']));self.assertEqual(again,a)
        self.assertEqual(self.s.request('/api/student/start',{})[0],409)
        self.login_teacher();sid=self.ok(self.t,'/api/teacher/dashboard')['students'][0]['id'];self.ok(self.t,'/api/teacher/retry',dict(studentId=sid))
        new=self.ok(self.s,'/api/student/start',{});self.assertNotEqual(a['id'],new['id']);self.assertEqual(len(self.ok(self.s,'/api/student/me')['attempts']),2)
    def test_ten_simultaneous_students(self):
        clients=[self.register(Client(self.base),f'Оқушы Тест {i}',server.BANK['classes'][i%8]) for i in range(10)]
        def run(c):
            a=self.ok(c,'/api/student/start',{});r=a['responses'];r[0]=self.right(a)[0];return self.update(c,a,r,1)
        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:attempts=list(pool.map(run,clients))
        self.login_teacher();dash=self.ok(self.t,'/api/teacher/dashboard');self.assertEqual(len(dash['attempts']),10)
        self.assertTrue(all(a['position']==1 and a['answered']==1 for a in dash['attempts']))
        for a in attempts:self.assertEqual(len({q['id'] for q in a['questions']}),a['total'])
        same_grade=[tuple(q['id'] for q in a['questions']) for a in attempts if a['trackId']=='grade7'];self.assertGreater(len(set(same_grade)),1)
    def test_timeout_and_stale_revision(self):
        self.register();a=self.ok(self.s,'/api/student/start',{});old=dict(id=a['id'],responses=a['responses'],position=0,revision=0)
        self.ok(self.s,'/api/student/progress',old);self.assertEqual(self.s.request('/api/student/progress',old)[0],409)
        with server.connect() as con:con.execute('UPDATE attempts SET started=?',(time.time()-2800,))
        a=self.ok(self.s,'/api/student/me')['attempts'][0];self.assertEqual(a['status'],'completed');self.assertEqual(a['score'],0);self.assertEqual(a['durationSec'],2700)
    def test_partial_table_draft_and_bad_navigation(self):
        self.register();a=self.ok(self.s,'/api/student/start',{})
        # Force a table first, preserving a full unique bank ordering.
        table=next(q for q in server.BANK['tracks']['grade7']['questions'] if q['type']=='table_fill')
        with server.connect() as con:
            order=json.loads(con.execute('SELECT ordering FROM attempts').fetchone()[0]);order.remove(table['id']);order.insert(0,table['id']);con.execute('UPDATE attempts SET ordering=?',(json.dumps(order),))
        a=self.ok(self.s,'/api/student/start',{});r=a['responses'];cell=next(c for row in table['tableRows'] for c in row if isinstance(c,dict));r[0]={cell['inputId']:cell['answer']}
        a=self.update(self.s,a,r,0)
        self.assertEqual(a['responses'],r)
        self.assertEqual(self.s.request('/api/student/progress',dict(id=a['id'],responses=r,position=2,revision=a['revision']))[0],400)
    def test_private_files_and_origin(self):
        for path in ('/questions.json','/.local/data.sqlite3','/server.py','/../questions.json'):
            try:
                self.s.opener.open(self.base+path);self.fail('Private file exposed')
            except HTTPError as e:self.assertEqual(e.code,404)
        req=Request(self.base+'/api/teacher/login',data=b'{"pin":"1234"}',headers={'Content-Type':'application/json','Origin':'https://another.example'})
        with self.assertRaises(HTTPError) as e:self.s.opener.open(req)
        self.assertEqual(e.exception.code,403)

if __name__=='__main__':unittest.main()
