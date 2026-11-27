import 'server-only';
import nodemailer from 'nodemailer';
import type { AuthMail } from './service';

// Local-only SMTP sink. No authentication, external relay, message logging or
// SMTP transport selected from request data. Production delivery is out of scope.
export function smtpDelivery(env: Readonly<Record<string,string|undefined>> = process.env): (mail: AuthMail) => Promise<void> {
  if (env.AUTH_SMTP_HOST !== 'mailpit' && env.AUTH_SMTP_HOST !== '127.0.0.1') throw new Error('LOCAL_SMTP_REQUIRED');
  const port = Number(env.AUTH_SMTP_PORT ?? '1025');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP_PORT_REQUIRED');
  const transport = nodemailer.createTransport({ host:env.AUTH_SMTP_HOST,port,secure:false,ignoreTLS:true,
    connectionTimeout:3000,greetingTimeout:3000,socketTimeout:5000,logger:false,debug:false });
  return async ({to,kind,token}) => {
    // Tokens travel only in SMTP body, not URLs (access logs/referrers/history).
    await transport.sendMail({from:'Cardalog PoC <no-reply@cardalog.invalid>',to,
      subject:kind === 'VERIFY' ? 'Verify your Cardalog email' : 'Reset your Cardalog password',
      text:`${kind === 'VERIFY' ? 'Open /verify-email' : 'Open /reset-password/confirm'} on your Cardalog instance and paste this single-use token:\n\n${token}\n\nDo not share it. This is a local PoC message.`});
  };
}
