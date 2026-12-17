#!/usr/bin/env python3
"""Run the actual Worker-pinned Wrangler against a loopback API and fake token.

Requires Node and the Worker package-lock dependencies. No real account, data
or credential is read. This is a regression fixture for explicit staged config,
SQL path and account/UUID selection, not a production migration test.
"""
import http.server, json, os, pathlib, subprocess, tempfile, threading, urllib.parse

project=pathlib.Path(__file__).resolve().parents[2]
cli=project/'cloudflare'/'worker'/'node_modules'/'wrangler'/'bin'/'wrangler.js'
assert json.loads((cli.parents[1]/'package.json').read_text())['version']=='4.157.0'
a='0123456789abcdef0123456789abcdef'; wrong='11111111111111111111111111111111'
db='01234567-0123-0123-0123-0123456789ab'; other='11111111-1111-1111-1111-111111111111'
mark='0000000a-00000000-0000-0000-000000000000'
base=f'/client/v4/accounts/{a}/d1/database/{db}'; seen=[]; files=[]
class Mock(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def reply(self,data=None,status=200,raw=False):
  v=json.dumps(data if raw else {'success':status==200,'result':data,'errors':[],'messages':[]}).encode()
  self.send_response(status); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(v))); self.end_headers(); self.wfile.write(v)
 def do_GET(self):
  p=urllib.parse.urlparse(self.path).path; seen.append(('GET',p,''))
  if p==base: return self.reply({'uuid':db,'name':'reviewed-db','version':'production','file_size':0})
  if p==base+'/time_travel/bookmark': return self.reply({'bookmark':mark})
  if p.endswith('/tokens/verify'): return self.reply({'id':'fixture-token','status':'active'})
  return self.reply(None,404)
 def do_POST(self):
  p=urllib.parse.urlparse(self.path).path; q=json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))))
  sql=q.get('sql',''); seen.append(('POST',p,sql))
  if p.endswith('/graphql'): return self.reply({'data':{'viewer':{'accounts':[{'d1AnalyticsAdaptiveGroups':[]}]}}},raw=True)
  if p!=base+'/query': return self.reply(None,404)
  up=sql.strip().upper(); result=[]
  if 'FROM SQLITE_MASTER' in up:
   result=[{'name':'d1_migrations'}]
  elif up.startswith('SELECT') and 'D1_MIGRATIONS' in up:
   result=[{'name':f,'id':i+1} for i,f in enumerate(files)]
  elif up.startswith('CREATE TABLE IF NOT EXISTS'):
   pass
  elif '-- REVIEWED_FILE_ONLY' in sql:
   assert '0002_reviewed.sql' in sql and 'UNREVIEWED_FILE_MUST_NOT_RUN' not in sql
   files.append('0002_reviewed.sql')
  else:
   return self.reply(None,404)
  return self.reply([{'success':True,'results':result,'meta':{'duration':1,'rows_read':0,'rows_written':0}}])

s=http.server.ThreadingHTTPServer(('127.0.0.1',0),Mock); threading.Thread(target=s.serve_forever,daemon=True).start()
with tempfile.TemporaryDirectory(prefix='osler-pinned-loopback-') as d:
 r=pathlib.Path(d); stage=r/'.wrangler'/'osler-d1-verified'; (stage/'migrations').mkdir(parents=True); (r/'migrations').mkdir()
 def write_config(folder,account,id,name):
  (folder/'wrangler.toml').write_text(f'name = "osler-d1-confirmed-apply"\naccount_id = "{account}"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "{name}"\ndatabase_id = "{id}"\n')
 write_config(stage,a,db,'reviewed-db'); write_config(r,wrong,other,'not-reviewed-db')
 (stage/'migrations'/'0002_reviewed.sql').write_text('-- REVIEWED_FILE_ONLY\nSELECT 2;\n'); (r/'migrations'/'0001_unreviewed.sql').write_text('-- UNREVIEWED_FILE_MUST_NOT_RUN\nSELECT 1;\n')
 config=stage.joinpath('wrangler.toml').relative_to(r).as_posix()
 env={'PATH':os.environ['PATH'],'HOME':d,'XDG_CONFIG_HOME':d,'XDG_CACHE_HOME':d,'CLOUDFLARE_API_BASE_URL':f'http://127.0.0.1:{s.server_port}/client/v4','CLOUDFLARE_API_TOKEN':'fixture-token-never-used-outside-loopback','CLOUDFLARE_ACCOUNT_ID':wrong,'WRANGLER_SEND_METRICS':'false','WRANGLER_SEND_ERROR_REPORTS':'false','CI':'1','HTTPS_PROXY':'http://127.0.0.1:1','HTTP_PROXY':'http://127.0.0.1:1','NO_PROXY':'127.0.0.1'}
 def run(*args):
  p=subprocess.run(['node',str(cli),*args,'--config',config],cwd=r,env=env,stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=18)
  if p.returncode: raise RuntimeError((args,p.stdout,p.stderr,seen))
  return p.stdout
 identity=json.loads(run('d1','info','DB','--json')); assert identity['uuid']==db and identity['name']=='reviewed-db'
 history=json.loads(run('d1','execute','DB','--remote','--json','--command',"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")); assert history[0]['results']==[{'name':'d1_migrations'}]
 receipt=json.loads(run('d1','time-travel','info','DB','--json')); assert receipt['bookmark']==mark
 before=list(seen); assert all(sql.startswith('SELECT') for _,_,sql in before if sql)
 run('d1','migrations','apply','DB','--remote')
 after=json.loads(run('d1','execute','DB','--remote','--json','--command','SELECT name FROM d1_migrations ORDER BY id'))
 assert after[0]['results'][0]['name']=='0002_reviewed.sql' and files==['0002_reviewed.sql']
 assert all(wrong not in p and other not in p for _,p,_ in seen), seen
 assert all(base in p for _,p,_ in seen if '/d1/database/' in p), seen
 print('Pinned Wrangler 4.157.0 against localhost only: explicit staged config selected the reviewed account and UUID despite a conflicting root config and account environment.')
 for verb,path,sql in seen:
  print(verb,path,sql.splitlines()[0] if sql else '')
 print('Exactly the reviewed file reached the loopback server. The unreviewed root migration was not read or dispatched.')
s.shutdown()
