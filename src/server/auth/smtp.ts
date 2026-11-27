import 'server-only';
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import { createConnection, type Socket } from 'node:net';
import type { AuthMail } from './service';
import type { MailDelivery } from './reset-mail';

// Local-only SMTP sink. No authentication, external relay, message logging or
// SMTP transport selected from request data. Production delivery is out of scope.
export function smtpDelivery(env: Readonly<Record<string,string|undefined>> = process.env): MailDelivery {
  if (env.AUTH_SMTP_HOST !== 'mailpit' && env.AUTH_SMTP_HOST !== '127.0.0.1') throw new Error('LOCAL_SMTP_REQUIRED');
  const port = Number(env.AUTH_SMTP_PORT ?? '1025');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP_PORT_REQUIRED');
  const host = env.AUTH_SMTP_HOST;
  return async ({to,kind,token}: AuthMail, signal?: AbortSignal) => {
    if (signal?.aborted) throw new Error('SMTP_ABORTED');
    let socket: Socket | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { socket?.destroy(new Error('SMTP_ABORTED')); };
    signal?.addEventListener('abort', abort, {once:true});
    const options: SMTPTransport.Options = { host,port,secure:false,ignoreTLS:true,
      connectionTimeout:3000,greetingTimeout:3000,socketTimeout:5000,logger:false,debug:false,
      getSocket: (_options, callback) => {
        socket = createConnection({host,port});
        const failed = (error: Error) => { clearTimeout(connectTimer); callback(error, {}); };
        socket.once('error', failed);
        connectTimer = setTimeout(() => socket?.destroy(new Error('SMTP_CONNECT_TIMEOUT')), 3000);
        socket.once('connect', () => {
          clearTimeout(connectTimer);
          socket!.removeListener('error', failed);
          callback(null, {connection:socket});
        });
        if (signal?.aborted) abort();
      },
    };
    const transport = nodemailer.createTransport(options);
    try {
    // Tokens travel only in SMTP body, not URLs (access logs/referrers/history).
    await transport.sendMail({from:'Cardalog PoC <no-reply@cardalog.invalid>',to,
      subject:kind === 'VERIFY' ? 'Verify your Cardalog email' : 'Reset your Cardalog password',
      text:`${kind === 'VERIFY' ? 'Open /verify-email' : 'Open /reset-password/confirm'} on your Cardalog instance and paste this single-use token:\n\n${token}\n\nDo not share it. This is a local PoC message.`});
    } catch (error) {
      if (signal?.aborted) throw new Error('SMTP_ABORTED');
      throw error;
    } finally {
      clearTimeout(connectTimer);
      signal?.removeEventListener('abort', abort);
      socket?.destroy();
      transport.close();
    }
  };
}
