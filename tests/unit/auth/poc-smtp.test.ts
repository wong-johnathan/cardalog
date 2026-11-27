import { createServer } from 'node:net';
import { afterEach,expect,it,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { smtpDelivery } from '../../../src/server/auth/smtp';
afterEach(()=>vi.restoreAllMocks());
it('uses the real SMTP client over loopback; message tokens are in SMTP body only',async()=>{
  let message='';
  const server=createServer(socket=>{
    socket.write('220 fixture.local ESMTP\r\n');
    let buffer='',data=false;
    socket.on('data',b=>{
      buffer+=b.toString();
      while(buffer.includes('\r\n')) {
        const i=buffer.indexOf('\r\n'),line=buffer.slice(0,i);buffer=buffer.slice(i+2);
        if(data) {if(line==='.') {data=false;socket.write('250 accepted\r\n');} else message+=line+'\r\n';}
        else if(line.startsWith('EHLO')) socket.write('250-fixture.local\r\n250 SIZE 100000\r\n');
        else if(line.startsWith('DATA')) {data=true;socket.write('354 data\r\n');}
        else if(line.startsWith('QUIT')) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  try {
    const address=server.address();if(!address||typeof address==='string') throw new Error('SERVER_ADDRESS');
    const deliver=smtpDelivery({AUTH_SMTP_HOST:'127.0.0.1',AUTH_SMTP_PORT:String(address.port)});
    await deliver({to:'synthetic@example.invalid',kind:'VERIFY',token:'fixture-opaque-token-not-a-real-credential'});
    expect(message).toContain('Subject: Verify your Cardalog email');
    expect(message).toContain('fixture-opaque-token-not-a-real-credential');
    expect(message).toContain('/verify-email');
    expect(message).not.toContain('?token=');
  } finally {await new Promise<void>(r=>server.close(()=>r()));}
});
it('refuses external SMTP and invalid ports',()=>{
  expect(()=>smtpDelivery({AUTH_SMTP_HOST:'smtp.external.invalid'})).toThrow('LOCAL_SMTP_REQUIRED');
  expect(()=>smtpDelivery({AUTH_SMTP_HOST:'127.0.0.1',AUTH_SMTP_PORT:'NaN'})).toThrow('SMTP_PORT_REQUIRED');
});
