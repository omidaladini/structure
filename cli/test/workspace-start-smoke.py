"""Reproduce dev UID remapping while attachments are already waiting (no mounts/auth)."""
import os, subprocess, time
for image in ['structure:latest','structure:debian']:
    name='structure-uid-race-'+str(os.getpid())
    command="while [ ! -f /tmp/go ]; do sleep .1; done; exec /entrypoint.sh node -e 'require(\"fs\").writeFileSync(\"/tmp/structure-runtime.json\",\"ready\",{mode:384});setInterval(()=>{},1000)'"
    subprocess.run(['docker','run','-d','--name',name,'--network','none','-e','HOST_UID=1000','-e','HOST_GID=1000','--entrypoint','sh',image,'-c',command],check=True,stdout=subprocess.DEVNULL)
    probe="const fs=require('fs');fs.writeFileSync('/tmp/probe-'+process.getuid(),'');const t=setInterval(()=>{try{const s=fs.readFileSync('/tmp/structure-runtime.json','utf8');if(s!=='ready')process.exit(2);console.log(process.getuid(),process.env.HOME);clearInterval(t)}catch(e){if(e.code!=='ENOENT'){console.error(e.code);process.exit(3)}}},50);setTimeout(()=>process.exit(4),15000).unref();"
    try:
        old_uid=subprocess.check_output(['docker','exec',name,'id','-u','dev'],text=True).strip()
        assert old_uid!='1000'
        old=subprocess.Popen(['docker','exec','--user','dev',name,'node','-e',probe],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        new=subprocess.Popen(['docker','exec','--user','1000:1000','-e','HOME=/home/dev',name,'node','-e',probe],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        for _ in range(100):
            if subprocess.run(['docker','exec',name,'sh','-c','test -f /tmp/probe-1000 && test -f /tmp/probe-'+old_uid],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:break
            time.sleep(.05)
        else:raise AssertionError('Attachments did not start before remapping')
        subprocess.run(['docker','exec',name,'touch','/tmp/go'],check=True)
        old_out,old_err=old.communicate(timeout=25);new_out,new_err=new.communicate(timeout=25)
        assert old.returncode==3 and 'EACCES' in old_err,(old_out,old_err)
        assert new.returncode==0 and '1000 /home/dev' in new_out,(new_out,new_err)
        print(image+': reproduced old EACCES; final UID/GID attachment reads private runtime successfully',flush=True)
    finally:subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
