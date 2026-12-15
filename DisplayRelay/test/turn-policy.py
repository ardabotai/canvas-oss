# Isolated actual coturn protocol checks; no production connections or persistent credentials.
import ipaddress
import os,socket,struct,time,hmac,hashlib,base64,tempfile,pathlib,subprocess,json,shutil,argparse
parser=argparse.ArgumentParser();parser.add_argument("--turn-server-binary",required=True);args=parser.parse_args()
root=pathlib.Path(tempfile.mkdtemp(prefix='canvas-turn-policy-'));proc=None;sockets=[];results=[]
secret=os.urandom(32).hex();realm='canvas-policy.invalid';cookie=0x2112a442
probe=socket.socket();probe.bind(('127.0.0.1',0));port=probe.getsockname()[1];probe.close()
def attr(t,v):return struct.pack('!HH',t,len(v))+v+b'\0'*((-len(v))%4)
def exchange(sock,method,attrs,auth=None):
 tid=os.urandom(12);body=b''.join(attrs)
 if auth:
  user,password,nonce=auth
  body+=attr(6,user.encode())+attr(0x14,realm.encode())+attr(0x15,nonce)
  header=struct.pack('!HHI',method,len(body)+24,cookie)+tid
  key=hashlib.md5((user+':'+realm+':'+password).encode()).digest()
  body+=attr(8,hmac.new(key,header+body,hashlib.sha1).digest())
 packet=struct.pack('!HHI',method,len(body),cookie)+tid+body;sock.sendto(packet,('127.0.0.1',port));reply,_=sock.recvfrom(4096)
 assert reply[8:20]==tid
 out={};pos=20
 while pos<len(reply):
  t,n=struct.unpack('!HH',reply[pos:pos+4]);out[t]=reply[pos+4:pos+4+n];pos+=4+n+(-n)%4
 code=out.get(9);return (code[2]*100+code[3] if code else 200),out
transport=attr(0x19,b'\x11\0\0\0')
def allocation(user,password):
 s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(2);s.bind(('127.0.0.1',0));sockets.append(s)
 code,data=exchange(s,3,[transport]);assert code==401
 auth=(user,password,data[0x15]);code,data=exchange(s,3,[transport],auth);return s,auth,code
try:
 config=['listening-ip=127.0.0.1','relay-ip=127.0.0.1',f'listening-port={port}',f'realm={realm}','use-auth-secret',f'static-auth-secret={secret}','no-tls','no-dtls','no-cli','no-tcp-relay','no-multicast-peers','user-quota=2','total-quota=3','max-bps=2000000','bps-capacity=6000000',f'pidfile={root}/turn.pid',f'log-file={root}/turn.log','simple-log','no-stdout-log',
 'denied-peer-ip=0.0.0.0-0.255.255.255','denied-peer-ip=10.0.0.0-10.255.255.255','denied-peer-ip=100.64.0.0-100.127.255.255','denied-peer-ip=127.0.0.0-127.255.255.255','denied-peer-ip=169.254.0.0-169.254.255.255','denied-peer-ip=172.16.0.0-172.31.255.255','denied-peer-ip=192.168.0.0-192.168.255.255','denied-peer-ip=192.0.2.44']
 # Nonzero one-byte minima avoid coturn's unspecified-minimum/family bug and
 # its bytewise IPv6 ordering. Their union covers every nonzero IPv6 address.
 config += ['denied-peer-ip='+str(ipaddress.IPv6Address(1<<(8*i)))+'-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff' for i in range(16)]
 cfg=root/'turn.conf';cfg.write_text('\n'.join(config));cfg.chmod(0o600)
 proc=subprocess.Popen([args.turn_server_binary,'-c',str(cfg)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);time.sleep(.6);assert proc.poll() is None
 quota_id=base64.urlsafe_b64encode(hmac.new(secret.encode(),b'canvas-turn-device-v1\0fixture-device',hashlib.sha256).digest()).decode().rstrip('=')
 user=f'{int(time.time())+3600}:{quota_id}';password=base64.b64encode(hmac.new(secret.encode(),user.encode(),hashlib.sha1).digest()).decode()
 _,_,code=allocation(user,'wrong-fixture-password');assert code==401;results.append({'case':'wrong_credentials','code':code})
 expired=f'{int(time.time())-60}:expired';expiredpass=base64.b64encode(hmac.new(secret.encode(),expired.encode(),hashlib.sha1).digest()).decode()
 _,_,code=allocation(expired,expiredpass);assert code==401;results.append({'case':'expired_credentials','code':code})
 s,auth,code=allocation(user,password);assert code==200;results.append({'case':'valid_authenticated_allocation','code':code})
 # coturn 4.7 treats an unspecified range lower bound (::) as family-agnostic.
 # A positive public-IP permission catches accidentally blocking all IPv4 peers.
 public='198.51.100.77'
 value=struct.pack('!BBH',0,1,49170^(cookie>>16))+bytes(a^b for a,b in zip(socket.inet_aton(public),struct.pack('!I',cookie)))
 code,_=exchange(s,8,[attr(0x12,value)],auth);assert code==200
 results.append({'case':'public_ipv4_permission_with_ipv6_denied','code':code})
 for ip in ['0.0.0.1','10.17.0.5','100.93.72.114','127.0.0.1','169.254.169.254','172.19.0.1','192.168.86.153','192.0.2.44']:
  value=struct.pack('!BBH',0,1,9999^(cookie>>16))+bytes(a^b for a,b in zip(socket.inet_aton(ip),struct.pack('!I',cookie)))
  code,_=exchange(s,8,[attr(0x12,value)],auth);assert code==403,(ip,code)
 results.append({'case':'eight_protected_destinations','code':403})
 # This IPv4-only allocation must also reject IPv6 peers, including trailing-zero cases.
 for ip in ['::1','2001:db8::100','fe80::100','ff02::1']:
  # The request transaction ID is part of XOR-PEER-ADDRESS for IPv6; use a
  # dedicated exchange below to build it consistently.
  tid=os.urandom(12);raw=socket.inet_pton(socket.AF_INET6,ip)
  value=struct.pack('!BBH',0,2,9999^(cookie>>16))+bytes(a^b for a,b in zip(raw,struct.pack('!I',cookie)+tid))
  user,password,nonce=auth;body=attr(0x12,value)+attr(6,user.encode())+attr(0x14,realm.encode())+attr(0x15,nonce)
  header=struct.pack('!HHI',8,len(body)+24,cookie)+tid;key=hashlib.md5((user+':'+realm+':'+password).encode()).digest();body+=attr(8,hmac.new(key,header+body,hashlib.sha1).digest())
  s.sendto(struct.pack('!HHI',8,len(body),cookie)+tid+body,('127.0.0.1',port));reply,_=s.recvfrom(4096);assert reply[8:20]==tid
  pos=20;code=None
  while pos<len(reply):
   typ,n=struct.unpack('!HH',reply[pos:pos+4]);v=reply[pos+4:pos+4+n]
   if typ==9:code=v[2]*100+v[3]
   pos+=4+n+(-n)%4
  assert code in (403,443),code
 results.append({'case':'ipv6_peers_including_trailing_zero_rejected','codes':[403,443]})
 renewed=f'{int(time.time())+3660}:{quota_id}';renewedpass=base64.b64encode(hmac.new(secret.encode(),renewed.encode(),hashlib.sha1).digest()).decode()
 _,_,code=allocation(renewed,renewedpass);assert code==200
 _,_,code=allocation(user,password);assert code==486;results.append({'case':'stable_device_quota_across_different_expiry_credentials','code':code})
 other=f'{int(time.time())+3600}:other';otherpass=base64.b64encode(hmac.new(secret.encode(),other.encode(),hashlib.sha1).digest()).decode()
 _,_,code=allocation(other,otherpass);assert code==200
 _,_,code=allocation(other,otherpass);assert code==486;results.append({'case':'global_allocation_quota','code':code})
 print(json.dumps({'scope':'isolated loopback coturn 4.7.0, temporary credentials; proposed policy only, production unchanged','passed':results},indent=2))
finally:
 for s in sockets:s.close()
 if proc and proc.poll() is None:
  proc.terminate()
  try:proc.wait(3)
  except subprocess.TimeoutExpired:proc.kill();proc.wait(3)
 shutil.rmtree(root)
