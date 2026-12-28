import type { PinoLogger } from 'nestjs-pino';

import type { OutgoingMail } from '../mail.types';
import { LogMailTransport } from './log-mail.transport';
import { MailDeliveryError, SmtpMailTransport } from './smtp-mail.transport';

const sendMail = jest.fn(() => Promise.resolve({}));
const close = jest.fn();
const createTransport = jest.fn((_url: string) => ({ sendMail, close }));
jest.mock('nodemailer', () => ({
  createTransport: (url: string) => createTransport(url),
}));

const mail: OutgoingMail = {
  to: 'someone@example.com',
  subject: 'Reset your password',
  text: 'Open https://app.example.com/reset-password?token=SECRET-TOKEN',
  html: '<a href="https://app.example.com/reset-password?token=SECRET-TOKEN">Reset</a>',
  template: 'password-reset',
};

describe('LogMailTransport', () => {
  const logger = () => ({ info: jest.fn<undefined, [Record<string, unknown>, string]>() });

  it('never logs the body (single-use tokens) or the recipient in production', async () => {
    const log = logger();
    await new LogMailTransport(log as unknown as PinoLogger, false).send(mail, 'Chat <no-reply@x>');

    expect(log.info).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(log.info.mock.calls[0]);
    expect(logged).not.toContain('SECRET-TOKEN');
    expect(logged).not.toContain(mail.to);
    expect(log.info.mock.calls[0]?.[0]).toEqual({
      mail: {
        from: 'Chat <no-reply@x>',
        subject: mail.subject,
        template: 'password-reset',
      },
    });
  });

  it('logs the text body in development, so links can be followed locally', async () => {
    const log = logger();
    await new LogMailTransport(log as unknown as PinoLogger, true).send(mail, 'from');
    expect(log.info.mock.calls[0]?.[0]).toMatchObject({ mail: { to: mail.to, text: mail.text } });
    // The HTML version is never logged.
    expect(JSON.stringify(log.info.mock.calls[0])).not.toContain('<a href');
  });
});

describe('SmtpMailTransport', () => {
  it('sends text and HTML through nodemailer with the configured sender', async () => {
    const transport = new SmtpMailTransport('smtps://user:pass@smtp.example.com:465');
    await transport.send(mail, 'Chat <no-reply@chat.example>');

    expect(createTransport).toHaveBeenCalledWith('smtps://user:pass@smtp.example.com:465');
    expect(sendMail).toHaveBeenCalledWith({
      from: 'Chat <no-reply@chat.example>',
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });
    transport.close();
    expect(close).toHaveBeenCalled();
  });

  it('propagates delivery failures so the mail job is retried', async () => {
    sendMail.mockImplementationOnce(() => Promise.reject(new Error('421 try again later')));
    const transport = new SmtpMailTransport('smtp://localhost:2525');
    await expect(transport.send(mail, 'from')).rejects.toThrow('421');
  });

  it('removes addresses from the failure, which is logged', async () => {
    sendMail.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(
          new Error(
            "Can't send mail - all recipients were rejected: 550 5.1.1 <someone@example.com>: Recipient address rejected",
          ),
          { code: 'EENVELOPE', responseCode: 550 },
        ),
      ),
    );
    const failure = await new SmtpMailTransport('smtp://localhost:2525')
      .send(mail, 'from')
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MailDeliveryError);
    expect(failure).toMatchObject({ code: 'EENVELOPE', responseCode: 550 });
    expect((failure as Error).message).toBe(
      "Can't send mail - all recipients were rejected: 550 5.1.1 <<address>>: Recipient address rejected",
    );
    expect(MailDeliveryError.from('odd').message).toBe('Email delivery failed');
  });
});
