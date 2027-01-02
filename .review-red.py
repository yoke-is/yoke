import subprocess
from pathlib import Path
logs=Path('.proof-results'); logs.mkdir(exist_ok=True)
names=['tests::a_link_stopped_before_creation_can_resume_the_same_request',
       'tests::a_link_retried_after_a_relay_failure_keeps_its_prepared_address',
       'tests::a_resumed_answer_request_keeps_its_first_result_when_the_answer_moves']
r=subprocess.run(['cargo','test','--locked','--features','dev-tools,update-e2e','--lib','--','--exact',*names],cwd='src-tauri',stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=1800)
(logs/'review-red.log').write_text(r.stdout)
print('review regressions exit',r.returncode,flush=True)
print('\n'.join(r.stdout.splitlines()[-110:]),flush=True)
assert r.returncode==101
assert 'running 3 tests' in r.stdout and '3 failed' in r.stdout
for name in names: assert 'test '+name+' ... FAILED' in r.stdout
for message in ['an unstarted request can resume','a confirmed retry can finish the prepared link','a moved answer does not replace the first result']: assert message in r.stdout
